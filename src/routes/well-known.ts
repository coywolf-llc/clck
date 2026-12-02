import { hostSwitches } from "../db/oauth-settings";
import type { AppEnv } from "../env";
import { domainBaseUrl } from "../http/context";
import { methodNotAllowed, plainNotFound } from "../http/errors";
import { issuerOrigin } from "../http/host";
import {
  authorizationServerMetadata,
  ISSUER_METADATA_PATH,
  protectedResourceMetadata,
  RESOURCE_METADATA_PATHS,
} from "../oauth/metadata";

/**
 * `/.well-known/*` (spec section 5, step 3; docs/plan-phase-6.md, "Step 2b"). The path is
 * reserved on every domain (Q151). It serves the OAuth metadata documents only
 * (src/oauth/metadata.ts):
 *
 * - `/.well-known/oauth-authorization-server`: on the primary domain, while `oauth` is on.
 * - `/.well-known/oauth-protected-resource/api/mcp`: on each domain, while `oauth` and the
 *   domain's `mcp` are on.
 * - `/.well-known/oauth-protected-resource/api/v1`: on each domain, while `oauth` is on.
 *
 * Every other path under it (`/.well-known/openid-configuration` and the root
 * `/.well-known/oauth-protected-resource` too), a path with a query (a resource or an issuer
 * of this install has none, RFC 8414 section 3 and RFC 9728 section 3.1), and an unknown host
 * get the plain `404`, never the not-found behavior of the domain (a `302` to the root is a
 * wrong answer to a client that looks for metadata). `GET` and `HEAD` only. One D1 call: the
 * domain of the host and the switches. No cookie is read or set, and there is no CORS header.
 */
export async function wellKnown(
  env: AppEnv,
  url: URL,
  hostname: string,
  isPrimary: boolean,
  method: string,
): Promise<Response> {
  const host = await hostSwitches(env.DB, hostname);
  if (!host) return plainNotFound();
  if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
  if (host.oauth !== 1 || url.search !== "") return plainNotFound();
  const issuer = issuerOrigin(env, url);
  const path = url.pathname;
  if (path === ISSUER_METADATA_PATH) {
    return isPrimary
      ? metadataAnswer(authorizationServerMetadata(issuer), method)
      : plainNotFound();
  }
  for (const kind of ["mcp", "api"] as const) {
    if (path !== RESOURCE_METADATA_PATHS[kind]) continue;
    if (kind === "mcp" && host.mcp !== 1) return plainNotFound();
    return metadataAnswer(
      protectedResourceMetadata({
        origin: domainBaseUrl(env, url, host),
        hostname: host.hostname,
        kind,
        issuer,
        mcpWriteOn: host.mcp_create === 1 || host.mcp_update === 1,
      }),
      method,
    );
  }
  return plainNotFound();
}

/** A metadata document: JSON, never stored by a cache, no body for `HEAD`. */
function metadataAnswer(document: unknown, method: string): Response {
  return new Response(method === "HEAD" ? null : JSON.stringify(document), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
