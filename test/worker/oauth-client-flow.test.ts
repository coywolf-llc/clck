import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import * as oauth from "oauth4webapi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeClientSecret } from "../../src/oauth/tokens";
import { outboundRuntime } from "../../src/outbound/fetch";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { noRequests } from "./helpers/fake-services";
import { seedClient, setSwitch } from "./helpers/oauth";
import { api, type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * An OAuth client that is not ours (`oauth4webapi`, a dev package, Q173) runs the whole flow
 * against the test Worker (docs/plan-phase-6.md, Task 15): discovery from a `401`, the resource
 * document, the issuer document with its issuer check, an authorization request with PKCE and
 * `resource`, the approve route with a test session in place of the person, the `iss` check,
 * the code exchange, a call, a refresh, and a revoke. The client checks each answer strictly,
 * so it finds what a hand-written server gets wrong.
 *
 * Every request goes to the test Worker through the client's `customFetch` option. No request
 * leaves the test pool: the global `fetch` and the Worker's outbound sender fail the test.
 */

const PUBLIC_ID = "clck_app_PPPPPPPPPPPPPPPPPPPPPP";
const CONF_ID = "clck_app_CCCCCCCCCCCCCCCCCCCCCC";
/** A public app on the user's computer: the loopback port is not compared (Q157). */
const LOOPBACK = "http://127.0.0.1/callback";
const LOOPBACK_SENT = "http://127.0.0.1:43123/callback";
const CALLBACK = "https://app.example/callback";
const MCP_URL = `${PRIMARY}/api/mcp`;
const API_URL = `${PRIMARY}/api/v1`;

let owner: Owner;
let primaryId: number;
let secret: string;
/** Every request that the client sent, in order. */
let sent: string[];

/** The client's only way out: the test Worker. */
const toWorker = async (url: string, init: RequestInit): Promise<Response> => {
  sent.push(`${init.method ?? "GET"} ${url}`);
  return exports.default.fetch(url, init);
};
const opts = { [oauth.customFetch]: toWorker };

/** The headers of a modern MCP request. */
function mcpHeaders(method: string, name?: string): Headers {
  const h = new Headers({
    "Content-Type": "application/json",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  });
  if (name) h.set("Mcp-Name", name);
  return h;
}

/** The body of a modern MCP request. */
function mcpBody(method: string, params: Record<string, unknown> = {}): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
}

/** What a protected resource request ended with: a response, or the error of the client. */
async function attempt(
  token: string,
  method: string,
  url: string,
  headers?: Headers,
  body?: string,
): Promise<Response | oauth.WWWAuthenticateChallengeError> {
  return oauth
    .protectedResourceRequest(token, method, new URL(url), headers, body, opts)
    .catch((e: unknown) => {
      expect(e).toBeInstanceOf(oauth.WWWAuthenticateChallengeError);
      return e as oauth.WWWAuthenticateChallengeError;
    });
}

/**
 * Sends a request with a token through the client, and returns the challenge of its `401`
 * (the client rejects such an answer with `WWWAuthenticateChallengeError`, from its own
 * strict parser of `WWW-Authenticate`).
 */
async function challengeOf(
  token: string,
  method: string,
  url: string,
  headers?: Headers,
  body?: string,
): Promise<oauth.WWWAuthenticateChallenge> {
  const e = await attempt(token, method, url, headers, body);
  expect(e).toBeInstanceOf(oauth.WWWAuthenticateChallengeError);
  const error = e as oauth.WWWAuthenticateChallengeError;
  expect(error.status).toBe(401);
  expect(error.cause).toHaveLength(1);
  return error.cause[0] as oauth.WWWAuthenticateChallenge;
}

/** Discovers the resource and its issuer from the `resource_metadata` of a challenge. */
async function discover(resource: string, challenge: oauth.WWWAuthenticateChallenge) {
  const resourceUrl = new URL(resource);
  const before = sent.length;
  const rs = await oauth.processResourceDiscoveryResponse(
    resourceUrl,
    await oauth.resourceDiscoveryRequest(resourceUrl, opts),
  );
  // The client builds the same address as the one in the challenge.
  expect(sent[before]).toBe(`GET ${challenge.parameters.resource_metadata}`);
  expect(rs.bearer_methods_supported).toEqual(["header"]);
  expect(rs.authorization_servers).toEqual([PRIMARY]);
  const issuer = new URL(rs.authorization_servers?.[0] as string);
  const as = await oauth.processDiscoveryResponse(
    issuer,
    await oauth.discoveryRequest(issuer, { ...opts, algorithm: "oauth2" }),
  );
  expect(as.code_challenge_methods_supported).toEqual(["S256"]);
  expect(as.authorization_response_iss_parameter_supported).toBe(true);
  expect(as.registration_endpoint).toBeUndefined();
  return { rs, as };
}

/**
 * The authorization request as the client makes it, with PKCE and `resource`. A test session
 * stands in for the person on the approval screen: the screen's read, then **Approve**.
 */
async function authorize(
  as: oauth.AuthorizationServer,
  client: oauth.Client,
  o: { redirectUri: string; resource: string; scope: string },
) {
  const verifier = oauth.generateRandomCodeVerifier();
  const state = oauth.generateRandomState();
  const url = new URL(as.authorization_endpoint as string);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", o.redirectUri);
  url.searchParams.set("scope", o.scope);
  url.searchParams.set("state", state);
  url.searchParams.set("resource", o.resource);
  url.searchParams.set("code_challenge", await oauth.calculatePKCECodeChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  expect(url.origin + url.pathname).toBe(`${PRIMARY}/admin/oauth/authorize`);

  const screen = await api(`/oauth/authorization${url.search}`, { cookie: owner.cookie });
  expect(screen.status, await screen.clone().text()).toBe(200);
  const approve = await api("/oauth/authorization/approve", {
    body: { query: url.search, scopes: o.scope.split(" ") },
    cookie: owner.cookie,
  });
  expect(approve.status, await approve.clone().text()).toBe(200);
  const redirectTo = new URL(((await approve.json()) as { redirect_to: string }).redirect_to);
  expect(redirectTo.origin + redirectTo.pathname).toBe(new URL(o.redirectUri).href);
  return { verifier, state, redirectTo };
}

beforeEach(async () => {
  await resetDb();
  sent = [];
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  await seedDomain({ hostname: "two.example.net" });
  await seedLink(primaryId, "spring", "https://example.org/spring");
  const made = await makeClientSecret();
  secret = made.secret;
  await seedClient({ client_id: PUBLIC_ID, name: "Desktop tool", redirect_uris: [LOOPBACK] });
  await seedClient({
    client_id: CONF_ID,
    name: "Server app",
    secret_hash: made.hash,
    redirect_uris: [CALLBACK],
  });
  await setSwitch(0, "oauth", true);
  await setSwitch(primaryId, "mcp", true);
  vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("A request left the test pool.");
  });
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
});

afterEach(() => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(outboundRuntime.fetch).not.toHaveBeenCalled();
  expect(sent.length).toBeGreaterThan(0);
  for (const line of sent) expect(line).toMatch(/^[A-Z]+ https:\/\/links\.example\.com\//);
  vi.restoreAllMocks();
});

describe("oauth4webapi against the test Worker", () => {
  it("connects a public app to the AI tools endpoint: discovery, PKCE, iss, exchange, call, refresh, revoke", async () => {
    // Discovery starts at the 401 of /api/mcp. Without a token, it has no error.
    const bare = await exports.default.fetch(MCP_URL, {
      method: "POST",
      headers: mcpHeaders("tools/list"),
      body: mcpBody("tools/list"),
    });
    expect(bare.status).toBe(401);
    expect(bare.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${PRIMARY}/.well-known/oauth-protected-resource/api/mcp", scope="links:read stats:read"`,
    );
    // The client's own parser reads the challenge of a token that does not work.
    const challenge = await challengeOf(
      `clck_at_${"A".repeat(62)}`,
      "POST",
      MCP_URL,
      mcpHeaders("tools/list"),
      mcpBody("tools/list"),
    );
    expect(challenge.scheme).toBe("bearer");
    expect(challenge.parameters).toEqual({
      resource_metadata: `${PRIMARY}/.well-known/oauth-protected-resource/api/mcp`,
      scope: "links:read stats:read",
      error: "invalid_token",
    });

    const { rs, as } = await discover(MCP_URL, challenge);
    expect(rs.resource).toBe(MCP_URL);
    expect(rs.scopes_supported).toEqual(["links:read", "stats:read"]);
    expect(as.token_endpoint_auth_methods_supported).toContain("none");
    expect(as.client_id_metadata_document_supported).toBe(true);
    // The issuer check: the issuer's document is refused for any other issuer.
    await expect(
      oauth.processDiscoveryResponse(
        new URL("https://two.example.net"),
        await oauth.discoveryRequest(new URL(PRIMARY), { ...opts, algorithm: "oauth2" }),
      ),
    ).rejects.toThrow(/issuer/);

    const client: oauth.Client = { client_id: PUBLIC_ID, token_endpoint_auth_method: "none" };
    const { verifier, state, redirectTo } = await authorize(as, client, {
      redirectUri: LOOPBACK_SENT,
      resource: MCP_URL,
      scope: "links:read stats:read",
    });
    // The iss check (RFC 9207): a wrong or missing `iss` is refused, and the right one passes.
    const wrongIss = new URL(redirectTo);
    wrongIss.searchParams.set("iss", "https://two.example.net");
    expect(() => oauth.validateAuthResponse(as, client, wrongIss, state)).toThrow(/iss/);
    const noIss = new URL(redirectTo);
    noIss.searchParams.delete("iss");
    expect(() => oauth.validateAuthResponse(as, client, noIss, state)).toThrow(/iss/);
    expect(() => oauth.validateAuthResponse(as, client, redirectTo, "another-state")).toThrow(
      /state/,
    );
    const params = oauth.validateAuthResponse(as, client, redirectTo, state);

    // The exchange: the client checks the form of the token answer.
    const tokens = await oauth.processAuthorizationCodeResponse(
      as,
      client,
      await oauth.authorizationCodeGrantRequest(
        as,
        client,
        oauth.None(),
        params,
        LOOPBACK_SENT,
        verifier,
        { ...opts, additionalParameters: { resource: MCP_URL } },
      ),
    );
    expect(tokens.token_type).toBe("bearer");
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.scope).toBe("links:read stats:read");
    expect(tokens.access_token).toMatch(/^clck_at_/);
    expect(tokens.refresh_token).toMatch(/^clck_rt_/);

    // A call.
    const call = (token: string) =>
      attempt(
        token,
        "POST",
        MCP_URL,
        mcpHeaders("tools/call", "list_links"),
        mcpBody("tools/call", { name: "list_links", arguments: { q: "spring" } }),
      );
    const first = (await call(tokens.access_token)) as Response;
    expect(first.status).toBe(200);
    expect(JSON.stringify(await first.json())).toContain("spring");

    // A refresh: new tokens, and the access token of before works to its own end (Q177).
    const refreshed = await oauth.processRefreshTokenResponse(
      as,
      client,
      await oauth.refreshTokenGrantRequest(
        as,
        client,
        oauth.None(),
        tokens.refresh_token as string,
        { ...opts, additionalParameters: { resource: MCP_URL } },
      ),
    );
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    expect(refreshed.access_token).not.toBe(tokens.access_token);
    expect(((await call(refreshed.access_token)) as Response).status).toBe(200);
    expect(((await call(tokens.access_token)) as Response).status).toBe(200);

    // A revoke ends the grant: both access tokens stop at once.
    await expect(
      oauth.processRevocationResponse(
        await oauth.revocationRequest(
          as,
          client,
          oauth.None(),
          refreshed.refresh_token as string,
          opts,
        ),
      ),
    ).resolves.toBeUndefined();
    for (const token of [refreshed.access_token, tokens.access_token]) {
      const after = await challengeOf(
        token,
        "POST",
        MCP_URL,
        mcpHeaders("tools/list"),
        mcpBody("tools/list"),
      );
      expect(after.parameters.error).toBe("invalid_token");
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants").first("n")).toBe(0);
  });

  it("connects a confidential app to the REST API; a code and a refresh token each work one time", async () => {
    const challenge = await challengeOf(`clck_at_${"B".repeat(62)}`, "GET", `${API_URL}/links`);
    expect(challenge.parameters.resource_metadata).toBe(
      `${PRIMARY}/.well-known/oauth-protected-resource/api/v1`,
    );
    expect(challenge.parameters.error).toBe("invalid_token");
    const { rs, as } = await discover(API_URL, challenge);
    expect(rs.scopes_supported).toEqual(["links:read", "stats:read", "links:write"]);
    expect(as.token_endpoint_auth_methods_supported).toEqual(
      expect.arrayContaining(["client_secret_basic", "client_secret_post"]),
    );

    const client: oauth.Client = { client_id: CONF_ID };
    const scope = "links:read stats:read links:write";
    const exchange = (auth: oauth.ClientAuth, p: URLSearchParams, verifier: string) =>
      oauth.authorizationCodeGrantRequest(as, client, auth, p, CALLBACK, verifier, {
        ...opts,
        additionalParameters: { resource: API_URL },
      });
    const { verifier, state, redirectTo } = await authorize(as, client, {
      redirectUri: CALLBACK,
      resource: API_URL,
      scope,
    });
    const params = oauth.validateAuthResponse(as, client, redirectTo, state);
    // A wrong secret is refused: `401` with the challenge of the scheme that the client used
    // (RFC 6749 section 5.2) and `invalid_client`. The code still works for the app.
    const wrong = await oauth
      .processAuthorizationCodeResponse(
        as,
        client,
        await exchange(oauth.ClientSecretBasic(`clck_cs_${"x".repeat(40)}`), params, verifier),
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(wrong).toBeInstanceOf(oauth.WWWAuthenticateChallengeError);
    const refused = wrong as oauth.WWWAuthenticateChallengeError;
    expect(refused.status).toBe(401);
    expect(refused.cause.map((c) => c.scheme)).toEqual(["basic"]);
    expect(await refused.response.json()).toMatchObject({ error: "invalid_client" });
    const tokens = await oauth.processAuthorizationCodeResponse(
      as,
      client,
      await exchange(oauth.ClientSecretBasic(secret), params, verifier),
    );
    expect(tokens.scope).toBe(scope);
    // The code works one time. Its second use ends the grant (`oauth_code_reused`).
    await expect(
      oauth.processAuthorizationCodeResponse(
        as,
        client,
        await exchange(oauth.ClientSecretBasic(secret), params, verifier),
      ),
    ).rejects.toMatchObject({ error: "invalid_grant" });
    expect(
      await challengeOf(tokens.access_token, "GET", `${API_URL}/links`).then(
        (c) => c.parameters.error,
      ),
    ).toBe("invalid_token");

    // Approve again, and exchange with the secret in the body this time.
    const again = await authorize(as, client, { redirectUri: CALLBACK, resource: API_URL, scope });
    const fresh = await oauth.processAuthorizationCodeResponse(
      as,
      client,
      await exchange(
        oauth.ClientSecretPost(secret),
        oauth.validateAuthResponse(as, client, again.redirectTo, again.state),
        again.verifier,
      ),
    );
    const call = (token: string) => attempt(token, "GET", `${API_URL}/links`);
    const listed = (await call(fresh.access_token)) as Response;
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await listed.json())).toContain("spring");

    const refresh = (token: string) =>
      oauth.refreshTokenGrantRequest(as, client, oauth.ClientSecretPost(secret), token, opts);
    const refreshed = await oauth.processRefreshTokenResponse(
      as,
      client,
      await refresh(fresh.refresh_token as string),
    );
    expect(((await call(refreshed.access_token)) as Response).status).toBe(200);
    // The old refresh token a second time: `invalid_grant`, and the grant ends (Q159).
    await expect(
      oauth.processRefreshTokenResponse(as, client, await refresh(fresh.refresh_token as string)),
    ).rejects.toMatchObject({ error: "invalid_grant" });
    const ended = await challengeOf(refreshed.access_token, "GET", `${API_URL}/links`);
    expect(ended.parameters.error).toBe("invalid_token");
    expect(
      (
        await env.DB.prepare(
          "SELECT type FROM auth_events WHERE type LIKE 'oauth_%' ORDER BY id",
        ).all<{ type: string }>()
      ).results.map((r) => r.type),
    ).toEqual([
      "oauth_grant_approved",
      "oauth_code_reused",
      "oauth_grant_approved",
      "oauth_refresh_reused",
    ]);
  });

  it("gets 403 insufficient_scope for a scope it did not get, 401 on the other resource, and no wider scope at a refresh", async () => {
    const challenge = await challengeOf(`clck_at_${"C".repeat(62)}`, "GET", `${API_URL}/links`);
    const { as } = await discover(API_URL, challenge);
    const client: oauth.Client = { client_id: CONF_ID };
    const { verifier, state, redirectTo } = await authorize(as, client, {
      redirectUri: CALLBACK,
      resource: API_URL,
      scope: "links:read",
    });
    const tokens = await oauth.processAuthorizationCodeResponse(
      as,
      client,
      await oauth.authorizationCodeGrantRequest(
        as,
        client,
        oauth.ClientSecretBasic(secret),
        oauth.validateAuthResponse(as, client, redirectTo, state),
        CALLBACK,
        verifier,
        opts,
      ),
    );
    // No stats scope: `403` with `insufficient_scope` and the scope to ask for.
    const stats = await attempt(tokens.access_token, "GET", `${API_URL}/stats`);
    expect(stats).toBeInstanceOf(oauth.WWWAuthenticateChallengeError);
    const error = stats as oauth.WWWAuthenticateChallengeError;
    expect(error.status).toBe(403);
    expect(error.cause[0]?.parameters).toMatchObject({
      error: "insufficient_scope",
      scope: "stats:read",
    });
    // A token of the REST resource on the AI tools endpoint: `401` (Q160).
    const other = await challengeOf(
      tokens.access_token,
      "POST",
      MCP_URL,
      mcpHeaders("tools/list"),
      mcpBody("tools/list"),
    );
    expect(other.parameters.error).toBe("invalid_token");
    // A refresh may narrow the scopes, never widen them (Q178).
    await expect(
      oauth.processRefreshTokenResponse(
        as,
        client,
        await oauth.refreshTokenGrantRequest(
          as,
          client,
          oauth.ClientSecretBasic(secret),
          tokens.refresh_token as string,
          { ...opts, additionalParameters: { scope: "links:read stats:read" } },
        ),
      ),
    ).rejects.toMatchObject({ error: "invalid_scope" });
  });
});
