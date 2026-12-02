import { OAUTH_SCOPES, type OAuthScope, type ResourceKind, resourceUri } from "../../shared/oauth";

/**
 * The two OAuth metadata documents (docs/plan-phase-6.md, "Step 2b", Q179). Pure functions with
 * no D1 call: the route (src/routes/well-known.ts) reads the domain and the switches in one
 * statement and passes what it read.
 *
 * - The authorization server metadata (RFC 8414) of the one issuer of the install,
 *   `https://<PRIMARY_DOMAIN>`, served on the primary domain only. Its `issuer` is the URL that
 *   the document is read from, without the well-known part (RFC 8414 section 3.3).
 * - The protected resource metadata (RFC 9728) of each resource of a domain. Its `resource` is
 *   the URL that the document is read from, without the well-known part (RFC 9728 section 3.3).
 *
 * There is no `registration_endpoint`: dynamic client registration is not built (Q154).
 * `client_id_metadata_document_supported` and the method `none` are always there while `oauth`
 * is on (Q179), so a client picks its metadata document and never looks for registration. A
 * document that the owner did not allow is refused on the approval screen.
 */

/** The paths of the authorization server, on the primary domain. */
export const AUTHORIZE_PATH = "/admin/oauth/authorize";
export const TOKEN_PATH = "/api/oauth/token";
export const REVOKE_PATH = "/api/oauth/revoke";

/** The well-known paths that are served. Every other path under `/.well-known` is `404`. */
export const ISSUER_METADATA_PATH = "/.well-known/oauth-authorization-server";
export const RESOURCE_METADATA_PATHS: Readonly<Record<ResourceKind, string>> = {
  mcp: "/.well-known/oauth-protected-resource/api/mcp",
  api: "/.well-known/oauth-protected-resource/api/v1",
};

/** The methods of client authentication at the token and revoke endpoints. */
export const CLIENT_AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;

/** The authorization server metadata (RFC 8414 section 2) of the issuer `issuer`. */
export function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}${AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${TOKEN_PATH}`,
    revocation_endpoint: `${issuer}${REVOKE_PATH}`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [...CLIENT_AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...CLIENT_AUTH_METHODS],
    scopes_supported: ["links:read", "links:write", "stats:read"],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  };
}

/**
 * The scopes that a resource offers. The REST resource offers all three. The MCP resource
 * offers `links:write` only while a write tool of the domain is on (`mcp_create` or
 * `mcp_update`): without one, no tool needs it. The `scope` of the MCP `401` uses this list too.
 */
export function resourceScopes(kind: ResourceKind, mcpWriteOn: boolean): OAuthScope[] {
  if (kind === "api" || mcpWriteOn) return [...OAUTH_SCOPES];
  return OAUTH_SCOPES.filter((s) => s !== "links:write");
}

/**
 * The protected resource metadata (RFC 9728 section 2) of one resource of a domain. `origin`
 * is the origin of the domain (`https://<hostname>`, or the request's origin in local mode),
 * `issuer` the one authorization server. One issuer in the list: Claude uses only the first.
 */
export function protectedResourceMetadata(o: {
  origin: string;
  hostname: string;
  kind: ResourceKind;
  issuer: string;
  mcpWriteOn: boolean;
}) {
  return {
    resource: resourceUri(o.origin, o.kind),
    authorization_servers: [o.issuer],
    scopes_supported: resourceScopes(o.kind, o.mcpWriteOn),
    bearer_methods_supported: ["header"],
    resource_name: `CLCK links of ${o.hostname} (${o.kind === "mcp" ? "MCP" : "REST API"})`,
  };
}
