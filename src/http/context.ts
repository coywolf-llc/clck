import type { DomainRow } from "../db/types";
import type { AppEnv } from "../env";
import { isLocalMode } from "./host";

/**
 * The domain of a request, set by the router before it calls a sub-app (REST API,
 * YOURLS API), so that the domain is read from D1 one time.
 */
export const requestDomain = new WeakMap<Request, DomainRow>();

/** `https://<hostname>` of a domain. In local mode, the request's protocol and port. */
export function domainBaseUrl(env: AppEnv, url: URL, domain: Pick<DomainRow, "hostname">): string {
  if (isLocalMode(env))
    return `${url.protocol}//${domain.hostname}${url.port ? `:${url.port}` : ""}`;
  return `https://${domain.hostname}`;
}
