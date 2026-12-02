import { describe, expect, it } from "vitest";
import {
  allowedScopes,
  appNameProblem,
  clientIdKind,
  DEFAULT_SCOPES,
  grantScopes,
  isLoopbackRedirect,
  MAX_REDIRECT_URI_LENGTH,
  matchRedirectUri,
  OAUTH_SCOPES,
  parseResource,
  parseScope,
  redirectHost,
  redirectUriProblem,
  resourceMetadataUrl,
  resourceUri,
  scopeLabel,
  scopesOfRole,
  scopeText,
} from "../../shared/oauth";
import {
  authenticateClient,
  checkClientDocument,
  clientIdUrlProblem,
  DOCUMENT_TEXT,
  MAX_AUTH_METHODS,
  MAX_DOCUMENT_BYTES,
  readClientCredentials,
} from "../../src/oauth/clients";
import {
  authorizationRedirect,
  bearerChallenge,
  oauthError,
  safeDescription,
  tokenAnswer,
} from "../../src/oauth/errors";
import { isChallenge, isChallengeMethod, isVerifier, s256, verifyPkce } from "../../src/oauth/pkce";
import { isSwitchKey, SWITCH_KEYS, SWITCHES } from "../../src/oauth/settings";
import {
  ACCESS_TTL_MS,
  accessHandleFor,
  CODE_TTL_MS,
  GRANT_TTL_MS,
  handleOf,
  hashSentToken,
  makeClientId,
  makeClientSecret,
  makeCode,
  makeHandleToken,
  oauthHash,
  REFRESH_TTL_MS,
  tokenKind,
} from "../../src/oauth/tokens";
import {
  CHATGPT_DOCUMENT,
  CHATGPT_DOCUMENT_FETCHED_ON,
  CHATGPT_DOCUMENT_SHA256,
  CHATGPT_DOCUMENT_URL,
  CHATGPT_REDIRECT_URI,
} from "../fixtures/chatgpt-client-document";

/** The OAuth rules (docs/plan-phase-6.md, Task 3): pure functions, no D1. */

describe("PKCE (RFC 7636, S256 only)", () => {
  // RFC 7636 appendix B.
  const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

  it("computes the example of appendix B", async () => {
    expect(await s256(VERIFIER)).toBe(CHALLENGE);
    expect(await verifyPkce(VERIFIER, CHALLENGE)).toBe(true);
    expect(await verifyPkce(`${VERIFIER.slice(0, -1)}l`, CHALLENGE)).toBe(false);
  });

  it("serves S256 only: plain and a missing method are refused", () => {
    expect(isChallengeMethod("S256")).toBe(true);
    for (const m of ["plain", "s256", "S512", "", null, undefined]) {
      expect(isChallengeMethod(m), String(m)).toBe(false);
    }
    // With plain, the challenge is the verifier; it is not a 43-character S256 value.
    expect(isChallenge(CHALLENGE)).toBe(true);
    for (const c of [`${CHALLENGE}A`, CHALLENGE.slice(1), `${CHALLENGE.slice(1)}=`, "", null]) {
      expect(isChallenge(c), String(c)).toBe(false);
    }
  });

  it("refuses a verifier under 43 or over 128 characters, or with other characters", async () => {
    expect(isVerifier("a".repeat(43))).toBe(true);
    expect(isVerifier(`${"a".repeat(124)}-._~`)).toBe(true);
    for (const v of ["a".repeat(42), "a".repeat(129), `${"a".repeat(42)}+`, `${"a".repeat(42)} `]) {
      expect(isVerifier(v), v).toBe(false);
      expect(await verifyPkce(v, await s256(v)), v).toBe(false);
    }
    expect(await verifyPkce(null, CHALLENGE)).toBe(false);
  });
});

describe("redirect URIs (Q157)", () => {
  const REG = "https://app.example.com/callback";

  it("matches an https URI as an exact string only", () => {
    expect(matchRedirectUri(REG, [REG])).toBe(REG);
    for (const other of [
      "https://app.example.com/other",
      "https://app.example.com/callback?x=1",
      "https://app.example.com/callback/",
      "https://app.example.com/Callback",
      "https://app.example.com/callback#x",
      "https://user@app.example.com/callback",
      "https://APP.example.com/callback",
      "https://app.example.com:443/callback",
      "https://app.example.com/./callback",
      "http://app.example.com/callback",
      "https://evil.example.com/callback",
      "",
      null,
    ]) {
      expect(matchRedirectUri(other, [REG]), String(other)).toBeNull();
    }
    // A query in a registered URI must match exactly too.
    const withQuery = "https://app.example.com/cb?tenant=a";
    expect(matchRedirectUri(withQuery, [withQuery])).toBe(withQuery);
    expect(matchRedirectUri("https://app.example.com/cb?tenant=b", [withQuery])).toBeNull();
  });

  it("refuses to register a fragment, user info, a wildcard, http on a public host, and other schemes", () => {
    expect(redirectUriProblem(REG)).toBeNull();
    expect(redirectUriProblem("https://claude.ai/api/mcp/auth_callback")).toBeNull();
    expect(redirectUriProblem("https://chatgpt.com/connector_platform_oauth_redirect")).toBeNull();
    const cases: [string, string][] = [
      ["https://app.example.com/cb#x", "fragment"],
      ["https://user:pw@app.example.com/cb", "user_info"],
      ["https://user@app.example.com/cb", "user_info"],
      ["https://*.example.com/cb", "wildcard"],
      ["https://app.example.com/*", "wildcard"],
      ["http://app.example.com/cb", "scheme"],
      ["com.example.app:/cb", "scheme"],
      ["myapp://cb", "scheme"],
      ["javascript:alert(1)", "scheme"],
      ["data:text/html,hi", "scheme"],
      ["ftp://app.example.com/cb", "scheme"],
      ["https://203.0.113.5/cb", "host"],
      ["https://[2001:db8::1]/cb", "host"],
      ["https://localhost/cb", "host"],
      ["https://app.example.com", "no_path"],
      ["https://app.example.com?x=1", "no_path"],
      ["https://APP.example.com/cb", "not_canonical"],
      ["https://app.example.com:443/cb", "not_canonical"],
      ["https://app.example.com/a/../cb", "not_canonical"],
      ["https://app.example.com/a b", "not_canonical"],
      ["HTTPS://app.example.com/cb", "not_canonical"],
      [`https://app.example.com/${"a".repeat(MAX_REDIRECT_URI_LENGTH)}`, "too_long"],
      ["not a url", "not_url"],
    ];
    for (const [uri, problem] of cases) expect(redirectUriProblem(uri), uri).toBe(problem);
  });

  it("allows any port of a loopback URI, and nothing else", () => {
    for (const reg of [
      "http://127.0.0.1/callback",
      "http://[::1]/callback",
      "http://localhost/callback",
      "http://localhost:3000/callback",
    ]) {
      expect(redirectUriProblem(reg), reg).toBeNull();
      expect(isLoopbackRedirect(reg)).toBe(true);
      const host = new URL(reg).hostname;
      for (const port of ["", ":1", ":53682", ":65535"]) {
        const asked = `http://${host}${port}/callback`;
        expect(matchRedirectUri(asked, [reg]), `${asked} for ${reg}`).toBe(asked);
      }
      for (const asked of [
        `http://${host}:8080/other`,
        `http://${host}:8080/callback/`,
        `http://${host}:8080/callback?x=1`,
        `https://${host}:8080/callback`,
        `http://${host}:8080/callback#x`,
        `http://user@${host}:8080/callback`,
        ...(host === "localhost" ? ["http://LOCALHOST:8080/callback"] : []),
      ]) {
        expect(matchRedirectUri(asked, [reg]), `${asked} for ${reg}`).toBeNull();
      }
    }
    // The hosts are not the same: localhost never matches 127.0.0.1.
    expect(
      matchRedirectUri("http://127.0.0.1:5/callback", ["http://localhost/callback"]),
    ).toBeNull();
    expect(matchRedirectUri("http://localhost:5/callback", ["http://[::1]/callback"])).toBeNull();
    expect(isLoopbackRedirect(REG)).toBe(false);
    expect(redirectHost(REG)).toBe("app.example.com");
    expect(redirectHost("http://[::1]:9/cb")).toBe("[::1]");
  });
});

describe("resources (Q160, RFC 8707)", () => {
  it("parses the exact forms, with the host and the scheme in any case", () => {
    expect(parseResource("https://clck.io/api/mcp")).toEqual({ hostname: "clck.io", kind: "mcp" });
    expect(parseResource("https://clck.io/api/v1")).toEqual({ hostname: "clck.io", kind: "api" });
    expect(parseResource("https://CLCK.IO/api/mcp")).toEqual({ hostname: "clck.io", kind: "mcp" });
    expect(parseResource("HTTPS://Two.Example.NET/api/v1")).toEqual({
      hostname: "two.example.net",
      kind: "api",
    });
  });

  it("refuses every other form", () => {
    for (const value of [
      "https://clck.io/api/mcp/",
      "https://clck.io/api/mcp?x=1",
      "https://clck.io/api/mcp#x",
      "https://clck.io/api/MCP",
      "https://clck.io/api/v2",
      "https://clck.io/api",
      "https://clck.io/",
      "https://clck.io",
      "https://clck.io/api/./mcp",
      "https://clck.io/api/%6Dcp",
      "https://clck.io:443/api/mcp",
      "https://user@clck.io/api/mcp",
      "https://clck.io./api/mcp",
      "https://clck..io/api/mcp",
      "http://clck.io/api/mcp",
      "http://localhost:8787/api/mcp",
      "ftp://clck.io/api/mcp",
      " https://clck.io/api/mcp",
      "",
      null,
      undefined,
    ]) {
      expect(parseResource(value), String(value)).toBeNull();
    }
  });

  it("allows http and a port for a local host in local mode only", () => {
    expect(parseResource("http://localhost:8787/api/mcp", { local: true })).toEqual({
      hostname: "localhost",
      kind: "mcp",
    });
    expect(parseResource("http://two.localhost:8787/api/v1", { local: true })).toEqual({
      hostname: "two.localhost",
      kind: "api",
    });
    expect(parseResource("http://clck.io/api/mcp", { local: true })).toBeNull();
    expect(parseResource("http://localhost:99999/api/mcp", { local: true })).toBeNull();
  });

  it("makes the resource URI and its metadata URL (RFC 9728 section 3.1)", () => {
    expect(resourceUri("https://clck.io", "mcp")).toBe("https://clck.io/api/mcp");
    expect(resourceMetadataUrl("https://clck.io", "api")).toBe(
      "https://clck.io/.well-known/oauth-protected-resource/api/v1",
    );
    // A made URI parses back to its own domain and kind.
    for (const kind of ["mcp", "api"] as const) {
      expect(parseResource(resourceUri("https://links.example.com", kind))).toEqual({
        hostname: "links.example.com",
        kind,
      });
    }
  });
});

describe("scopes (Q164)", () => {
  it("never give links:write to a viewer", () => {
    expect(scopesOfRole("viewer")).not.toContain("links:write");
    expect(allowedScopes(OAUTH_SCOPES, "viewer")).toEqual(["links:read", "stats:read"]);
    expect(allowedScopes(["links:write"], "viewer")).toEqual([]);
    expect(scopesOfRole("editor")).toContain("links:write");
    expect(scopesOfRole("owner")).toContain("links:write");
    expect(allowedScopes(["links:write", "links:read"], "editor")).toEqual([
      "links:read",
      "links:write",
    ]);
  });

  it("parses a scope parameter strictly, with the default for none", () => {
    expect(parseScope(null)).toEqual([...DEFAULT_SCOPES]);
    expect(parseScope("")).toEqual([...DEFAULT_SCOPES]);
    expect(parseScope("links:write links:read")).toEqual(["links:read", "links:write"]);
    expect(parseScope("stats:read stats:read")).toEqual(["stats:read"]);
    for (const bad of [
      "links:read  stats:read",
      " links:read",
      "links:read ",
      "links:read\tstats:read",
      "links:admin",
      "openid",
      "links:read,stats:read",
      "LINKS:READ",
      "a".repeat(201),
    ]) {
      expect(parseScope(bad), bad).toBeNull();
    }
    expect(scopeText(["links:write", "links:read"])).toBe("links:read links:write");
    expect(grantScopes("links:read other stats:read")).toEqual(["links:read", "stats:read"]);
  });

  it("has the labels of the approval screen", () => {
    expect(scopeLabel("links:write", "mcp")).toBe("Make links, and change titles, notes, and tags");
    expect(scopeLabel("links:write", "api")).toBe("Make, change, and delete links");
    expect(scopeLabel("links:read", "api")).toBe("Read links and UTM templates");
    expect(scopeLabel("stats:read", "mcp")).toBe("Read click numbers");
  });
});

describe("codes and tokens (Q158)", () => {
  it("has the formats and lifetimes of the plan", async () => {
    const { code, hash } = await makeCode();
    expect(code).toMatch(/^clck_ac_[A-Za-z0-9]{43}$/);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const access = await makeHandleToken("access");
    expect(access.token).toMatch(/^clck_at_[A-Za-z0-9]{62}$/);
    expect(handleOf(access.token)).toBe(access.handle);
    const refresh = await makeHandleToken("refresh");
    expect(refresh.token).toMatch(/^clck_rt_[A-Za-z0-9]{62}$/);
    expect(makeClientId()).toMatch(/^clck_app_[A-Za-z0-9]{22}$/);
    expect((await makeClientSecret()).secret).toMatch(/^clck_cs_[A-Za-z0-9]{40}$/);
    expect([CODE_TTL_MS, ACCESS_TTL_MS, REFRESH_TTL_MS, GRANT_TTL_MS]).toEqual([
      60_000,
      3_600_000,
      30 * 86_400_000,
      90 * 86_400_000,
    ]);
    // Each is new.
    expect((await makeCode()).code).not.toBe(code);
  });

  it("keeps the handle of a grant at a refresh, with a new secret part", async () => {
    const first = await makeHandleToken("refresh");
    const next = await makeHandleToken("refresh", first.handle);
    expect(next.handleHash).toBe(first.handleHash);
    expect(next.hash).not.toBe(first.hash);
    expect(next.token.slice(0, 30)).toBe(first.token.slice(0, 30));
    expect(await hashSentToken("refresh", next.token)).toEqual({
      handleHash: next.handleHash,
      hash: next.hash,
    });
  });

  it("makes the access handle from the refresh handle, one way (Task 7)", async () => {
    const refresh = await makeHandleToken("refresh");
    const handle = await accessHandleFor(refresh.handle);
    expect(handle).toMatch(/^[A-Za-z0-9]{22}$/);
    expect(handle).not.toBe(refresh.handle);
    // The same refresh handle gives the same access handle; another gives another.
    expect(await accessHandleFor(refresh.handle)).toBe(handle);
    expect(await accessHandleFor((await makeHandleToken("refresh")).handle)).not.toBe(handle);
    const access = await makeHandleToken("access", handle);
    expect(tokenKind(access.token)).toBe("access");
    expect(handleOf(access.token)).toBe(handle);
    // The refresh handle is in no part of the access token.
    expect(access.token).not.toContain(refresh.handle);
  });

  it("never reads an API token as an OAuth token, or the other way round", async () => {
    // The form of an API token (src/auth/api-tokens.ts; test/worker/oauth-db.test.ts checks a
    // made one).
    const api = `clck_${"aB3".repeat(13)}x`;
    expect(tokenKind(api)).toBe("api");
    const access = (await makeHandleToken("access")).token;
    const refresh = (await makeHandleToken("refresh")).token;
    const { code } = await makeCode();
    const { secret } = await makeClientSecret();
    const id = makeClientId();
    expect([access, refresh, code, secret, id].map(tokenKind)).toEqual([
      "access",
      "refresh",
      "code",
      "client_secret",
      "client_id",
    ]);
    // No OAuth text has the form of an API token, which has no `_` after `clck_`.
    for (const t of [access, refresh, code, secret, id])
      expect(/^clck_[A-Za-z0-9]{40}$/.test(t)).toBe(false);
    expect(await hashSentToken("access", api)).toBeNull();
    expect(await hashSentToken("access", refresh)).toBeNull();
    expect(await hashSentToken("refresh", access)).toBeNull();
    for (const bad of ["", "clck_at_", `${access}x`, access.slice(0, -1), `x${access}`]) {
      expect(tokenKind(bad), bad).not.toBe("access");
    }
  });

  it("hashes each kind with its own text: the same input gives another hash", async () => {
    const text = "clck_same_text";
    const hashes = await Promise.all([
      oauthHash("code", text),
      oauthHash("access", text),
      oauthHash("access_handle", text),
      oauthHash("refresh", text),
      oauthHash("refresh_handle", text),
      oauthHash("client_secret", text),
    ]);
    expect(new Set(hashes).size).toBe(hashes.length);
  });
});

describe("client ID URLs and metadata documents (Q154, Q155)", () => {
  const URL_ = "https://client.example.com/oauth/client.json";
  const install = ["links.example.com", "two.example.net"];

  it("allows an https URL with a path, a public host, and nothing else", () => {
    expect(clientIdUrlProblem(URL_, install)).toBeNull();
    expect(
      clientIdUrlProblem("https://claude.ai/oauth/claude-code-client-metadata", install),
    ).toBeNull();
    const cases: [string, string][] = [
      ["http://client.example.com/c.json", "scheme"],
      ["ftp://client.example.com/c.json", "scheme"],
      ["client.example.com/c.json", "not_url"],
      ["https://client.example.com", "path"],
      ["https://client.example.com/", "path"],
      ["https://client.example.com/a/../c.json", "dot_segment"],
      ["https://client.example.com/./c.json", "dot_segment"],
      ["https://client.example.com/%2e%2e/c.json", "dot_segment"],
      ["https://client.example.com/c.json?x=1", "query"],
      ["https://client.example.com/c.json#x", "fragment"],
      ["https://user@client.example.com/c.json", "user_info"],
      ["https://client.example.com:8443/c.json", "port"],
      ["https://client.example.com:443/c.json", "port"],
      ["https://Client.example.com/c.json", "not_canonical"],
      ["https://client.example.com/a b", "not_canonical"],
      ["https://203.0.113.9/c.json", "host"],
      ["https://[::1]/c.json", "host"],
      ["https://localhost/c.json", "host"],
      ["https://intranet.corp/c.json", "host"],
      ["https://links.example.com/c.json", "host"],
      ["https://TWO.example.net/c.json", "not_canonical"],
      ["https://two.example.net/c.json", "host"],
    ];
    for (const [url, problem] of cases) expect(clientIdUrlProblem(url, install), url).toBe(problem);
    expect(clientIdKind(URL_)).toBe("document");
    expect(clientIdKind(makeClientId())).toBe("registered");
    expect(clientIdKind("clck_app_short")).toBeNull();
    expect(clientIdKind("http://client.example.com/c.json")).toBeNull();
  });

  const doc = (over: Record<string, unknown> = {}) =>
    new TextEncoder().encode(
      JSON.stringify({
        client_id: URL_,
        client_name: "Example Client",
        redirect_uris: ["https://client.example.com/callback", "http://localhost/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        logo_uri: "https://client.example.com/logo.png",
        ...over,
      }),
    );

  it("keeps only the name and the redirect URIs of a good document", () => {
    expect(checkClientDocument(doc(), URL_)).toEqual({
      ok: true,
      document: {
        name: "Example Client",
        redirectUris: ["https://client.example.com/callback", "http://localhost/callback"],
      },
    });
    // No method is `none` (the draft: a missing method means none).
    expect(checkClientDocument(doc({ token_endpoint_auth_method: undefined }), URL_).ok).toBe(true);
  });

  it("refuses a secret, another client_id, no redirect URI, a size over 5 KB, and the rest", () => {
    const refused: [Uint8Array, string][] = [
      [doc({ client_secret: "s3cret" }), "client_secret"],
      [doc({ client_secret_expires_at: 0 }), "client_secret"],
      [doc({ client_id: "https://client.example.com/other.json" }), "client_id"],
      [doc({ client_id: `${URL_}/` }), "client_id"],
      [doc({ redirect_uris: [] }), "redirect_uris"],
      [doc({ redirect_uris: undefined }), "redirect_uris"],
      [doc({ redirect_uris: ["myapp://cb"] }), "redirect_uris"],
      [
        doc({ redirect_uris: ["https://a.example.com/cb", "https://a.example.com/cb"] }),
        "redirect_uris",
      ],
      [
        doc({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example.com/${i}`) }),
        "redirect_uris",
      ],
      [doc({ token_endpoint_auth_method: "client_secret_basic" }), "auth_method"],
      [doc({ token_endpoint_auth_method: "client_secret_post" }), "auth_method"],
      [doc({ token_endpoint_auth_method: "private_key_jwt" }), "auth_method"],
      [doc({ grant_types: ["client_credentials"] }), "grant_types"],
      [doc({ response_types: ["token"] }), "response_types"],
      [doc({ client_name: "" }), "client_name"],
      [doc({ client_name: "Claude‮" }), "client_name"],
      [doc({ client_name: "x".repeat(101) }), "client_name"],
      [doc({ padding: "x".repeat(MAX_DOCUMENT_BYTES) }), "too_large"],
      [new TextEncoder().encode("[1]"), "not_json"],
      [new TextEncoder().encode("not json"), "not_json"],
      [new Uint8Array([0x7b, 0xff, 0x7d]), "not_json"],
    ];
    for (const [bytes, problem] of refused) {
      expect(checkClientDocument(bytes, URL_), problem).toEqual({ ok: false, problem });
    }
    expect(appNameProblem("  Claude  ")).toBeNull();
    expect(appNameProblem("a​b")).toBe("hidden");
  });

  /** ChatGPT's real document, with fields changed (`undefined` removes one). */
  const chatgpt = (over: Record<string, unknown> = {}) =>
    new TextEncoder().encode(JSON.stringify({ ...JSON.parse(CHATGPT_DOCUMENT), ...over }));
  const accepted = {
    ok: true,
    document: { name: "ChatGPT", redirectUris: [CHATGPT_REDIRECT_URI] },
  };

  it("accepts ChatGPT's document as a public app, because its list of methods has none", async () => {
    const bytes = new TextEncoder().encode(CHATGPT_DOCUMENT);
    // The fixture is the exact bytes that were fetched on that day.
    expect(CHATGPT_DOCUMENT_FETCHED_ON).toBe("2026-12-02");
    expect(bytes.byteLength).toBe(590);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    expect([...digest].map((b) => b.toString(16).padStart(2, "0")).join("")).toBe(
      CHATGPT_DOCUMENT_SHA256,
    );
    // What the document says: a preference for private_key_jwt, and none in its list.
    expect(JSON.parse(CHATGPT_DOCUMENT)).toMatchObject({
      client_id: CHATGPT_DOCUMENT_URL,
      client_name: "ChatGPT",
      redirect_uris: [CHATGPT_REDIRECT_URI],
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      grant_types: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ],
      response_types: ["code"],
      jwks_uri: "https://chatgpt.com/oauth/jwks.json",
    });
    expect(clientIdUrlProblem(CHATGPT_DOCUMENT_URL, install)).toBeNull();
    // Only the name and the redirect URI are kept: no method, no key, no logo.
    expect(checkClientDocument(bytes, CHATGPT_DOCUMENT_URL)).toEqual(accepted);
  });

  it("refuses private_key_jwt with a list of methods that has no none", () => {
    const refused: unknown[][] = [
      ["private_key_jwt"],
      ["private_key_jwt", "tls_client_auth"],
      ["private_key_jwt", "None"],
    ];
    for (const list of refused) {
      expect(
        checkClientDocument(
          chatgpt({ token_endpoint_auth_methods_supported: list }),
          CHATGPT_DOCUMENT_URL,
        ),
        JSON.stringify(list),
      ).toEqual({ ok: false, problem: "auth_method" });
    }
    // The same document with none in its list is accepted: none is what decides.
    expect(
      checkClientDocument(
        chatgpt({ token_endpoint_auth_methods_supported: ["private_key_jwt", "none"] }),
        CHATGPT_DOCUMENT_URL,
      ),
    ).toEqual(accepted);
  });

  it("refuses private_key_jwt with no list of methods, as before", () => {
    expect(
      checkClientDocument(
        chatgpt({ token_endpoint_auth_methods_supported: undefined }),
        CHATGPT_DOCUMENT_URL,
      ),
    ).toEqual({ ok: false, problem: "auth_method" });
    // The list is what makes ChatGPT's document pass.
    expect(checkClientDocument(chatgpt(), CHATGPT_DOCUMENT_URL)).toEqual(accepted);
  });

  it("refuses a list of methods that is broken, also next to the method none", () => {
    const eleven = Array.from({ length: MAX_AUTH_METHODS + 1 }, (_, i) =>
      i === 0 ? "none" : `method_${i}`,
    );
    const broken: [string, Record<string, unknown>][] = [
      ["not an array", { token_endpoint_auth_methods_supported: "none" }],
      ["an object", { token_endpoint_auth_methods_supported: { 0: "none" } }],
      ["null", { token_endpoint_auth_methods_supported: null }],
      ["empty", { token_endpoint_auth_methods_supported: [] }],
      ["too long", { token_endpoint_auth_methods_supported: eleven }],
      ["a number", { token_endpoint_auth_methods_supported: ["none", 1] }],
      ["null in it", { token_endpoint_auth_methods_supported: ["none", null] }],
      ["an array in it", { token_endpoint_auth_methods_supported: [["none"]] }],
      ["an object in it", { token_endpoint_auth_methods_supported: ["none", {}] }],
      ["a duplicate", { token_endpoint_auth_methods_supported: ["none", "none"] }],
      ["an empty name", { token_endpoint_auth_methods_supported: ["none", ""] }],
      ["a long name", { token_endpoint_auth_methods_supported: ["none", "x".repeat(65)] }],
      ["a space", { token_endpoint_auth_methods_supported: ["none", "private key_jwt"] }],
      ["not ASCII", { token_endpoint_auth_methods_supported: ["nоne"] }],
      ["a hidden character", { token_endpoint_auth_methods_supported: ["none", "none​"] }],
      [
        "client_secret_basic",
        { token_endpoint_auth_methods_supported: ["none", "client_secret_basic"] },
      ],
      [
        "client_secret_post",
        { token_endpoint_auth_methods_supported: ["none", "client_secret_post"] },
      ],
      [
        "client_secret_jwt",
        { token_endpoint_auth_methods_supported: ["client_secret_jwt", "none"] },
      ],
      // The singular method must be in the list (draft 03 section 5).
      ["none not in the list", { token_endpoint_auth_methods_supported: ["private_key_jwt"] }],
      [
        "private_key_jwt not in the list",
        {
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_methods_supported: ["none"],
        },
      ],
      [
        "a singular that is not a text",
        { token_endpoint_auth_method: null, token_endpoint_auth_methods_supported: ["none"] },
      ],
    ];
    // `doc()` has token_endpoint_auth_method "none".
    for (const [label, over] of broken) {
      expect(checkClientDocument(doc(over), URL_), label).toEqual({
        ok: false,
        problem: "auth_methods",
      });
    }
    // Without the singular field too.
    expect(
      checkClientDocument(
        doc({
          token_endpoint_auth_method: undefined,
          token_endpoint_auth_methods_supported: "none",
        }),
        URL_,
      ),
    ).toEqual({ ok: false, problem: "auth_methods" });
    // The limits themselves pass.
    const ten = eleven.slice(0, MAX_AUTH_METHODS);
    expect(checkClientDocument(doc({ token_endpoint_auth_methods_supported: ten }), URL_).ok).toBe(
      true,
    );
    expect(
      checkClientDocument(
        doc({ token_endpoint_auth_methods_supported: ["none", "x".repeat(64)] }),
        URL_,
      ).ok,
    ).toBe(true);
  });

  describe("the count of the list of methods, with lists that are written out", () => {
    // Written out, not made from MAX_AUTH_METHODS: a changed limit fails here. Without the
    // singular field, so only the list decides.
    const withList = (list: string[]) =>
      checkClientDocument(
        doc({ token_endpoint_auth_method: undefined, token_endpoint_auth_methods_supported: list }),
        URL_,
      );

    it("accepts a list of 10 methods", () => {
      const ten = ["none", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9"];
      expect(ten).toHaveLength(10);
      expect(withList(ten).ok).toBe(true);
    });

    it("refuses a list of 11 methods", () => {
      const eleven = ["none", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10"];
      expect(eleven).toHaveLength(11);
      expect(withList(eleven)).toEqual({ ok: false, problem: "auth_methods" });
    });

    it("refuses an empty list as a broken list", () => {
      // auth_methods (a broken list), not auth_method (a list without none).
      expect(withList([])).toEqual({ ok: false, problem: "auth_methods" });
      expect(withList(["private_key_jwt"])).toEqual({ ok: false, problem: "auth_method" });
    });
  });

  it("refuses every method name that starts with client_secret, in any case", () => {
    const names = [
      "client_secret_basic",
      "client_secret_post",
      "client_secret_jwt",
      "client_secret",
      "client_secret_new",
      "client_secretx",
      "Client_Secret_Basic",
      "CLIENT_SECRET_POST",
      "client_SECRET_jwt",
    ];
    for (const name of names) {
      // In the list, next to none, with and without the singular none.
      for (const single of ["none", undefined]) {
        expect(
          checkClientDocument(
            doc({
              token_endpoint_auth_method: single,
              token_endpoint_auth_methods_supported: ["none", name],
            }),
            URL_,
          ),
          `${name} ${single}`,
        ).toEqual({ ok: false, problem: "auth_methods" });
      }
      // In the singular field: with a list that has it, with a list that does not, and alone.
      expect(
        checkClientDocument(
          doc({
            token_endpoint_auth_method: name,
            token_endpoint_auth_methods_supported: ["none", name],
          }),
          URL_,
        ),
        name,
      ).toEqual({ ok: false, problem: "auth_methods" });
      expect(
        checkClientDocument(
          doc({
            token_endpoint_auth_method: name,
            token_endpoint_auth_methods_supported: ["none"],
          }),
          URL_,
        ),
        name,
      ).toEqual({ ok: false, problem: "auth_methods" });
      expect(checkClientDocument(doc({ token_endpoint_auth_method: name }), URL_), name).toEqual({
        ok: false,
        problem: "auth_method",
      });
    }
    // A name that only has the text inside it is not of that family.
    expect(
      checkClientDocument(
        doc({ token_endpoint_auth_methods_supported: ["none", "x_client_secret_basic"] }),
        URL_,
      ).ok,
    ).toBe(true);
  });

  it("refuses jwks with jwks_uri, and a jwks with a private or a shared key", () => {
    const rsa = { kty: "RSA", kid: "a", n: "AQAB", e: "AQAB" };
    const ec = { kty: "EC", crv: "P-256", x: "AA", y: "AA" };
    const refused: [string, Record<string, unknown>][] = [
      ["both", { jwks: { keys: [rsa] }, jwks_uri: "https://client.example.com/jwks.json" }],
      ["both, with an empty set", { jwks: { keys: [] }, jwks_uri: "" }],
      ["both, with null", { jwks: { keys: [rsa] }, jwks_uri: null }],
      ...["d", "p", "q", "dp", "dq", "qi", "oth", "k"].map(
        (member): [string, Record<string, unknown>] => [
          `the member ${member}`,
          { jwks: { keys: [rsa, { ...ec, [member]: "AA" }] } },
        ],
      ),
      ["an empty private member", { jwks: { keys: [{ ...rsa, d: "" }] } }],
      ["a symmetric key", { jwks: { keys: [{ kty: "oct", k: "c2VjcmV0" }] } }],
      // A jwks that is not a JWK Set cannot be checked.
      ["a text", { jwks: "{}" }],
      ["null", { jwks: null }],
      ["an array", { jwks: [rsa] }],
      ["no keys", { jwks: {} }],
      ["keys that are not a list", { jwks: { keys: { 0: rsa } } }],
      ["a key that is not an object", { jwks: { keys: [rsa, "x"] } }],
      ["a key that is null", { jwks: { keys: [null] } }],
      ["a key that is a list", { jwks: { keys: [[rsa]] } }],
    ];
    for (const [label, over] of refused) {
      expect(checkClientDocument(doc(over), URL_), label).toEqual({ ok: false, problem: "jwks" });
      if (Object.hasOwn(over, "jwks_uri")) continue;
      // In ChatGPT's document too, in place of its jwks_uri.
      expect(
        checkClientDocument(
          chatgpt({ jwks: over.jwks, jwks_uri: undefined }),
          CHATGPT_DOCUMENT_URL,
        ),
        label,
      ).toEqual({ ok: false, problem: "jwks" });
    }
    // Public keys alone pass, and so does jwks_uri alone (ChatGPT's document has one).
    for (const over of [
      { jwks: { keys: [rsa, ec] } },
      { jwks: { keys: [] } },
      { jwks_uri: "https://client.example.com/jwks.json" },
    ]) {
      expect(checkClientDocument(doc(over), URL_).ok, JSON.stringify(over)).toBe(true);
    }
    expect(JSON.parse(CHATGPT_DOCUMENT).jwks_uri).toBe("https://chatgpt.com/oauth/jwks.json");
    expect(checkClientDocument(chatgpt(), CHATGPT_DOCUMENT_URL)).toEqual(accepted);
    expect(DOCUMENT_TEXT.jwks).toContain("never both");
  });

  it("accepts a document with the method none as before", () => {
    // Claude Code's document (fetched on 2026-12-02): the method none and no list.
    const claudeCode = "https://claude.ai/oauth/claude-code-client-metadata";
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        client_id: claudeCode,
        client_name: "Claude Code",
        client_uri: "https://claude.ai",
        redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    );
    expect(checkClientDocument(bytes, claudeCode)).toEqual({
      ok: true,
      document: {
        name: "Claude Code",
        redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
      },
    });
    for (const over of [
      {},
      { token_endpoint_auth_method: undefined },
      { token_endpoint_auth_methods_supported: ["none"] },
      { token_endpoint_auth_method: undefined, token_endpoint_auth_methods_supported: ["none"] },
    ]) {
      expect(checkClientDocument(doc(over), URL_), JSON.stringify(over)).toEqual({
        ok: true,
        document: {
          name: "Example Client",
          redirectUris: ["https://client.example.com/callback", "http://localhost/callback"],
        },
      });
    }
  });
});

describe("client authentication at the token endpoint (RFC 6749 section 2.3.1)", () => {
  const form = (fields: Record<string, string | string[]>) => {
    const f = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) f.append(k, x);
    return f;
  };
  const basic = (id: string, secret: string) =>
    `Basic ${btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`)}`;

  it("reads a public app, HTTP Basic, and client_secret_post", () => {
    expect(readClientCredentials(null, form({ client_id: "clck_app_x" }))).toEqual({
      ok: true,
      clientId: "clck_app_x",
      secret: null,
      method: "none",
    });
    expect(readClientCredentials(basic("clck_app_x", "s:e+c r/t"), form({}))).toEqual({
      ok: true,
      clientId: "clck_app_x",
      secret: "s:e+c r/t",
      method: "basic",
    });
    // The form encoding of RFC 6749 appendix B: `+` is a space.
    expect(readClientCredentials(`Basic ${btoa("a+b:c+d")}`, form({}))).toMatchObject({
      clientId: "a b",
      secret: "c d",
    });
    expect(
      readClientCredentials(null, form({ client_id: "clck_app_x", client_secret: "s" })),
    ).toEqual({ ok: true, clientId: "clck_app_x", secret: "s", method: "post" });
    // The same client ID in the body as in Basic is allowed.
    expect(
      readClientCredentials(basic("clck_app_x", "s"), form({ client_id: "clck_app_x" })).ok,
    ).toBe(true);
  });

  it("refuses Basic and a body secret at the same time, and every other mix", () => {
    const cases: [string | null, Record<string, string | string[]>, string, boolean][] = [
      [basic("clck_app_x", "s"), { client_secret: "s" }, "invalid_request", true],
      [basic("clck_app_x", "s"), { client_id: "clck_app_y" }, "invalid_request", true],
      // Another scheme than Basic is client authentication that is not served: invalid_client,
      // with no Basic challenge, and before every other check of the fields.
      ["Bearer abc", { client_id: "clck_app_x" }, "invalid_client", false],
      ["Bearer abc", {}, "invalid_client", false],
      ["bearer abc", { client_id: ["a", "b"] }, "invalid_client", false],
      ["Bearer abc", { client_id: "clck_app_x", client_secret: "s" }, "invalid_client", false],
      ["DPoP abc", { client_id: "clck_app_x" }, "invalid_client", false],
      ["Basic", { client_id: "clck_app_x" }, "invalid_client", false],
      ["", { client_id: "clck_app_x" }, "invalid_client", false],
      ["Basic ***", {}, "invalid_client", true],
      [`Basic ${btoa("no-colon")}`, {}, "invalid_client", true],
      [`Basic ${btoa(":secret")}`, {}, "invalid_client", true],
      [`Basic ${btoa("id:")}`, {}, "invalid_client", true],
      [null, {}, "invalid_client", false],
      [null, { client_secret: "s" }, "invalid_client", false],
      [null, { client_id: ["a", "b"] }, "invalid_request", false],
      [null, { client_id: "a", client_secret: ["s", "t"] }, "invalid_request", false],
    ];
    for (const [auth, fields, error, isBasic] of cases) {
      expect(
        readClientCredentials(auth, form(fields)),
        `${auth} ${JSON.stringify(fields)}`,
      ).toMatchObject({
        ok: false,
        error,
        basic: isBasic,
      });
    }
  });

  it("refuses a client assertion with invalid_client, from any app, before any lookup", () => {
    const assertion = {
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ4In0.c2ln",
    };
    const cases: [string | null, Record<string, string | string[]>, boolean][] = [
      [null, { client_id: CHATGPT_DOCUMENT_URL, ...assertion }, false],
      [null, assertion, false],
      [
        null,
        { client_id: CHATGPT_DOCUMENT_URL, client_assertion: assertion.client_assertion },
        false,
      ],
      [
        null,
        { client_id: CHATGPT_DOCUMENT_URL, client_assertion_type: assertion.client_assertion_type },
        false,
      ],
      [null, { client_id: "clck_app_x", client_secret: "s", ...assertion }, false],
      [null, { client_id: CHATGPT_DOCUMENT_URL, client_assertion: ["", "x"] }, false],
      [basic("clck_app_x", "s"), assertion, true],
    ];
    for (const [auth, fields, isBasic] of cases) {
      expect(
        readClientCredentials(auth, form(fields)),
        `${auth} ${JSON.stringify(fields)}`,
      ).toMatchObject({ ok: false, error: "invalid_client", basic: isBasic });
    }
    // A field without a value is as if it were omitted (RFC 6749 section 3.2).
    expect(
      readClientCredentials(
        null,
        form({ client_id: CHATGPT_DOCUMENT_URL, client_assertion: "", client_assertion_type: "" }),
      ),
    ).toEqual({ ok: true, clientId: CHATGPT_DOCUMENT_URL, secret: null, method: "none" });
  });

  it("authenticates a public app without a secret and a confidential app with its secret", async () => {
    const { secret, hash } = await makeClientSecret();
    expect(await authenticateClient({ secret_hash: null }, { secret: null })).toBe(true);
    expect(await authenticateClient({ secret_hash: null }, { secret })).toBe(false);
    expect(await authenticateClient({ secret_hash: hash }, { secret })).toBe(true);
    expect(await authenticateClient({ secret_hash: hash }, { secret: null })).toBe(false);
    expect(await authenticateClient({ secret_hash: hash }, { secret: `${secret}x` })).toBe(false);
    // The hash of the secret is never accepted as the secret.
    expect(await authenticateClient({ secret_hash: hash }, { secret: hash })).toBe(false);
  });
});

describe("answers (RFC 6749 section 5, RFC 6750 section 3)", () => {
  it("are JSON that no cache stores, in the OAuth form", async () => {
    const res = oauthError("invalid_grant", "The code is not valid.");
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Pragma")).toBe("no-cache");
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await res.json()).toEqual({
      error: "invalid_grant",
      error_description: "The code is not valid.",
    });
    const client = oauthError("invalid_client", "No.", { basic: true });
    expect(client.status).toBe(401);
    expect(client.headers.get("WWW-Authenticate")).toBe('Basic realm="clck", charset="UTF-8"');
    expect(oauthError("invalid_client", "No.").headers.get("WWW-Authenticate")).toBeNull();
    const limit = oauthError("invalid_request", "Too many.", { status: 429, retryAfter: 12.2 });
    expect([limit.status, limit.headers.get("Retry-After")]).toEqual([429, "13"]);
    const token = tokenAnswer({
      accessToken: "a",
      expiresIn: 3600,
      refreshToken: "r",
      scope: "links:read",
    });
    expect(token.headers.get("Cache-Control")).toBe("no-store");
    expect(await token.json()).toEqual({
      access_token: "a",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "r",
      scope: "links:read",
    });
  });

  it("keep error_description in the characters of RFC 6749", () => {
    expect(safeDescription('a "b" \\ cé\n')).toBe("a  b    c  ");
  });

  it("send the app back with code, state, and iss, each encoded", () => {
    const state = "a&b=c#d e/é";
    const url = authorizationRedirect("https://app.example.com/cb", {
      code: "clck_ac_x",
      state,
      iss: "https://links.example.com",
    });
    const parsed = new URL(url);
    expect(parsed.hash).toBe("");
    expect(parsed.searchParams.get("state")).toBe(state);
    expect(parsed.searchParams.get("iss")).toBe("https://links.example.com");
    expect(parsed.origin + parsed.pathname).toBe("https://app.example.com/cb");
    // A registered query stays, and a missing state is left out.
    const withQuery = authorizationRedirect("https://app.example.com/cb?tenant=a", {
      error: "access_denied",
      state: undefined,
      iss: "https://links.example.com",
    });
    expect(withQuery).toBe(
      "https://app.example.com/cb?tenant=a&error=access_denied&iss=https%3A%2F%2Flinks.example.com",
    );
  });

  it("build the Bearer challenges of the REST API and the MCP endpoint", () => {
    expect(
      bearerChallenge({
        realm: "clck",
        resourceMetadata: "https://clck.io/.well-known/oauth-protected-resource/api/v1",
      }),
    ).toBe(
      'Bearer realm="clck", resource_metadata="https://clck.io/.well-known/oauth-protected-resource/api/v1"',
    );
    expect(
      bearerChallenge({
        resourceMetadata: "https://clck.io/.well-known/oauth-protected-resource/api/mcp",
        error: "invalid_token",
        scope: "links:read stats:read",
      }),
    ).toBe(
      'Bearer resource_metadata="https://clck.io/.well-known/oauth-protected-resource/api/mcp", error="invalid_token", scope="links:read stats:read"',
    );
    expect(bearerChallenge({ error: "insufficient_scope", description: 'say "hi"' })).toBe(
      'Bearer error="insufficient_scope", error_description="say  hi "',
    );
  });
});

describe("switches (Q153)", () => {
  it("names four switches, one of the install and three of a domain, each with its audit types", () => {
    expect(SWITCH_KEYS).toEqual(["oauth", "mcp", "mcp_create", "mcp_update"]);
    expect(Object.values(SWITCHES).map((s) => s.scope)).toEqual([
      "install",
      "domain",
      "domain",
      "domain",
    ]);
    for (const key of SWITCH_KEYS) {
      expect(SWITCHES[key].on).toBe(`${key}_turned_on`);
      expect(SWITCHES[key].off).toBe(`${key}_turned_off`);
    }
    expect(SWITCHES.mcp_create.text).toContain("not health-checked until a person saves it");
    expect(isSwitchKey("mcp")).toBe(true);
    expect(isSwitchKey("rollup_day")).toBe(false);
  });
});
