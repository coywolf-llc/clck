import type { DomainRow } from "../db/types";
import type { AppEnv } from "../env";
import { isLocalMode } from "./host";

/**
 * The domain of a request, set by the router before it calls a sub-app (REST API,
 * YOURLS API), so that the domain is read from D1 one time.
 */
export const requestDomain = new WeakMap<Request, DomainRow>();

/** `https://<hostname>` of a domain. In local mode, the request's own origin. */
export function domainBaseUrl(env: AppEnv, url: URL, domain: DomainRow): string {
  if (isLocalMode(env) && url.hostname.toLowerCase() === domain.hostname) return url.origin;
  return `https://${domain.hostname}`;
}
