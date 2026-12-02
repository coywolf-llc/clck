import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { isReservedSlug, RESERVED_PATHS } from "../../shared/reserved";
import { slugProblem } from "../../shared/slug";
import { handleRequest } from "../../src/app";
import { createApiToken } from "../../src/auth/api-tokens";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { countingDb } from "./helpers/groups";
import { seedClient, setSwitch } from "./helpers/oauth";
import { api, type Owner, setupOwner } from "./helpers/request";

/**
 * `/.well-known/*` (docs/plan-phase-6.md, Tasks 1 and 5, "Step 2b", Q151, Q179): a reserved
 * path on every domain. It serves the OAuth metadata documents while the owner's switches are
 * on. Every other path under it is the plain 404, never the not-found behavior of the domain,
 * and `.well-known` is never a slug.
 */

const PRIMARY = "https://links.example.com";
const OTHER = "https://two.example.net";
const FORMS = [".well-known", ".Well-Known", ".WELL-KNOWN"];

const get = (url: string, init?: RequestInit) =>
  exports.default.fetch(url, { redirect: "manual", ...init });

async function expectPlainNotFound(res: Response, label: string): Promise<void> {
  expect(res.status, label).toBe(404);
  expect(res.headers.get("Location"), label).toBeNull();
  expect(res.headers.get("Content-Type"), label).toBe("text/plain; charset=utf-8");
  expect(res.headers.get("Cache-Control"), label).toBe("no-store");
  expect(res.headers.get("X-Content-Type-Options"), label).toBe("nosniff");
  expect(res.headers.get("Set-Cookie"), label).toBeNull();
  expect(res.headers.get("Access-Control-Allow-Origin"), label).toBeNull();
}

describe("/.well-known/* routing", () => {
  let otherId: number;

  beforeEach(async () => {
    await resetDb();
    await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    // The not-found mode `redirect_root` would answer 302 for a path that is not a link.
    otherId = await seedDomain({
      hostname: "two.example.net",
      root_mode: "redirect",
      root_url: "https://example.com/home",
      not_found_mode: "redirect_root",
    });
  });

  it("answers the plain 404 for every path while oauth is off, never the not-found behavior of the domain", async () => {
    for (const base of [PRIMARY, OTHER]) {
      for (const path of [
        "/.well-known",
        "/.well-known/",
        "/.well-known/anything",
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/api/mcp",
        "/.well-known/openid-configuration",
        "/.well-known/a/b/c?x=1",
      ]) {
        for (const method of ["GET", "HEAD"]) {
          await expectPlainNotFound(await get(`${base}${path}`, { method }), `${method} ${path}`);
        }
      }
    }
  });

  it("is never a link, also for a link that has the slug from before the update", async () => {
    // A link that was made before `.well-known` was reserved. The check migration stops the
    // update while such a link is live; here the row is written after the migrations.
    await seedLink(otherId, ".well-known", "https://example.com/old");
    await expectPlainNotFound(await get(`${OTHER}/.well-known`), "the old link");
  });

  it("redirects another case to the lowercase path", async () => {
    for (const [base, path] of [
      [OTHER, "/.Well-Known/x?y=1"],
      [PRIMARY, "/.WELL-KNOWN/oauth-authorization-server"],
      [OTHER, "/.well-Known"],
    ] as const) {
      const res = await get(`${base}${path}`);
      expect(res.status, path).toBe(302);
      expect(res.headers.get("Location"), path).toBe(path.toLowerCase());
    }
  });

  it("refuses methods other than GET and HEAD with 405", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await get(`${OTHER}/.well-known/oauth-authorization-server`, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, HEAD");
    }
  });

  it("answers the plain 404 on an unknown host, for every method", async () => {
    for (const method of ["GET", "HEAD", "POST"]) {
      await expectPlainNotFound(
        await get("https://unknown.example.org/.well-known/oauth-authorization-server", {
          method,
        }),
        method,
      );
    }
    expect((await get("https://unknown.example.org/.Well-Known/x")).status).toBe(404);
  });

  it("is in both reserved lists", () => {
    for (const form of FORMS) {
      expect(isReservedSlug(form), form).toBe(true);
      expect(slugProblem(form), form).toBe("reserved");
    }
    expect(RESERVED_PATHS).toContain("/.well-known");
    // Only the exact segment: other slugs with dots stay valid.
    for (const slug of ["well-known", ".well-known-1", "x.well-known", ".well"]) {
      expect(slugProblem(slug), slug).toBeNull();
    }
  });
});

describe("`.well-known` as a slug (spec section 17)", () => {
  let owner: Owner;
  let primaryId: number;
  let token: string;

  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    token = (
      await createApiToken(env.DB, primaryId, {
        name: "t",
        scopes: ["links:read", "links:write"],
        expiresAt: null,
        createdBy: null,
      })
    ).token;
  });

  const linkCount = async () =>
    (await env.DB.prepare("SELECT count(*) AS n FROM links").first<number>("n")) ?? 0;

  it("is refused in the admin API, and the slug check names it reserved", async () => {
    for (const slug of FORMS) {
      const res = await api(`/domains/${primaryId}/links`, {
        body: { destination: "https://example.com/", slug },
        cookie: owner.cookie,
      });
      expect(res.status, slug).toBe(400);
      expect(await res.json(), slug).toMatchObject({ error: { code: "slug_reserved" } });
      const check = await api(`/domains/${primaryId}/slug-check?slug=${encodeURIComponent(slug)}`, {
        cookie: owner.cookie,
      });
      expect(await check.json(), slug).toMatchObject({ available: false, reason: "reserved" });
    }
    expect(await linkCount()).toBe(0);
  });

  it("is refused by POST /links and by bulk create", async () => {
    const call = (path: string, body: unknown) =>
      get(`${PRIMARY}/api/v1${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const slug of FORMS) {
      const one = await call("/links", { destination: "https://example.com/", slug });
      expect(one.status, slug).toBe(400);
      expect(await one.json(), slug).toMatchObject({ error: { code: "slug_reserved" } });
      const bulk = await call("/links/bulk", {
        links: [
          { destination: "https://example.com/a", slug: "fine" },
          { destination: "https://example.com/b", slug },
        ],
      });
      expect(bulk.status, slug).toBe(400);
      expect(await bulk.json(), slug).toMatchObject({ error: { code: "slug_reserved" } });
    }
    expect(await linkCount()).toBe(0);
  });

  it("is refused by YOURLS shorturl", async () => {
    for (const keyword of FORMS) {
      const q = new URLSearchParams({
        action: "shorturl",
        signature: token,
        url: "https://example.com/y",
        keyword,
        format: "json",
      });
      const res = await get(`${PRIMARY}/yourls-api.php?${q}`);
      expect(res.status, keyword).toBe(400);
      expect(await res.json(), keyword).toMatchObject({ status: "fail", code: "error:keyword" });
    }
    expect(await linkCount()).toBe(0);
  });
});

describe("the metadata documents (Task 5)", () => {
  let primaryId: number;
  let otherId: number;

  const AS = "/.well-known/oauth-authorization-server";
  const MCP = "/.well-known/oauth-protected-resource/api/mcp";
  const REST = "/.well-known/oauth-protected-resource/api/v1";

  beforeEach(async () => {
    await resetDb();
    primaryId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    otherId = await seedDomain({
      hostname: "two.example.net",
      not_found_mode: "redirect_root",
      root_mode: "redirect",
      root_url: "https://example.com/home",
    });
  });

  async function document(url: string): Promise<Record<string, unknown>> {
    const res = await get(url);
    expect(res.status, url).toBe(200);
    expect(res.headers.get("Content-Type"), url).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control"), url).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options"), url).toBe("nosniff");
    expect(res.headers.get("Set-Cookie"), url).toBeNull();
    for (const [name] of res.headers) expect(name.startsWith("access-control-"), name).toBe(false);
    return (await res.json()) as Record<string, unknown>;
  }

  it("answers 404 for every path while oauth is off, with every domain switch on", async () => {
    for (const id of [primaryId, otherId]) {
      for (const key of ["mcp", "mcp_create", "mcp_update"]) await setSwitch(id, key, true);
    }
    await seedClient({ kind: "document", client_id: "https://client.example.com/c.json" });
    for (const base of [PRIMARY, OTHER]) {
      for (const path of [AS, MCP, REST]) {
        await expectPlainNotFound(await get(`${base}${path}`), `${base}${path}`);
      }
    }
  });

  it("serves the issuer document on the primary domain only, with the issuer it was read from", async () => {
    await setSwitch(0, "oauth", true);
    const doc = await document(`${PRIMARY}${AS}`);
    expect(doc).toEqual({
      issuer: PRIMARY,
      authorization_endpoint: `${PRIMARY}/admin/oauth/authorize`,
      token_endpoint: `${PRIMARY}/api/oauth/token`,
      revocation_endpoint: `${PRIMARY}/api/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      revocation_endpoint_auth_methods_supported: [
        "none",
        "client_secret_basic",
        "client_secret_post",
      ],
      scopes_supported: ["links:read", "links:write", "stats:read"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
    // RFC 8414 section 3.3: the issuer is the URL of the document without the well-known part.
    expect(`${doc.issuer}${AS}`).toBe(`${PRIMARY}${AS}`);
    // No app at all: the metadata document form and `none` are there anyway (Q179).
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_clients").first("n")).toBe(0);
    expect(doc).not.toHaveProperty("registration_endpoint");
    // HEAD: the same headers, no body.
    const head = await get(`${PRIMARY}${AS}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    // Another domain of the install is not the issuer.
    await expectPlainNotFound(await get(`${OTHER}${AS}`), "issuer on another domain");
  });

  it("serves each domain's own resource documents, with the same issuer", async () => {
    await setSwitch(0, "oauth", true);
    await setSwitch(primaryId, "mcp", true);
    await setSwitch(otherId, "mcp", true);
    for (const [base, host] of [
      [PRIMARY, "links.example.com"],
      [OTHER, "two.example.net"],
    ] as const) {
      expect(await document(`${base}${MCP}`)).toEqual({
        resource: `${base}/api/mcp`,
        authorization_servers: [PRIMARY],
        scopes_supported: ["links:read", "stats:read"],
        bearer_methods_supported: ["header"],
        resource_name: `CLCK links of ${host} (MCP)`,
      });
      expect(await document(`${base}${REST}`)).toEqual({
        resource: `${base}/api/v1`,
        authorization_servers: [PRIMARY],
        scopes_supported: ["links:read", "stats:read", "links:write"],
        bearer_methods_supported: ["header"],
        resource_name: `CLCK links of ${host} (REST API)`,
      });
    }
  });

  it("answers 404 for the MCP resource while the domain's mcp is off", async () => {
    await setSwitch(0, "oauth", true);
    await setSwitch(primaryId, "mcp", true);
    // The write switches alone do not open the MCP resource.
    await setSwitch(otherId, "mcp_create", true);
    await setSwitch(otherId, "mcp_update", true);
    await document(`${PRIMARY}${MCP}`);
    await expectPlainNotFound(await get(`${OTHER}${MCP}`), "mcp off");
    // The REST resource needs only oauth.
    await document(`${OTHER}${REST}`);
  });

  it("lists links:write for the MCP resource only with a write switch", async () => {
    await setSwitch(0, "oauth", true);
    await setSwitch(otherId, "mcp", true);
    const scopes = async () => (await document(`${OTHER}${MCP}`)).scopes_supported;
    expect(await scopes()).toEqual(["links:read", "stats:read"]);
    await setSwitch(otherId, "mcp_create", true);
    expect(await scopes()).toEqual(["links:read", "stats:read", "links:write"]);
    await setSwitch(otherId, "mcp_create", false);
    await setSwitch(otherId, "mcp_update", true);
    expect(await scopes()).toEqual(["links:read", "stats:read", "links:write"]);
    // The switch of another domain changes nothing here.
    await setSwitch(otherId, "mcp_update", false);
    await setSwitch(primaryId, "mcp_create", true);
    expect(await scopes()).toEqual(["links:read", "stats:read"]);
  });

  it("answers 404 for every other path, a query, and an unknown host", async () => {
    await setSwitch(0, "oauth", true);
    await setSwitch(primaryId, "mcp", true);
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/",
      "/.well-known/oauth-protected-resource/api",
      "/.well-known/oauth-protected-resource/api/mcp/",
      "/.well-known/oauth-protected-resource/API/MCP",
      "/.well-known/oauth-protected-resource/api/v2",
      "/.well-known/openid-configuration",
      "/.well-known/oauth-authorization-server/",
      "/.well-known/oauth-authorization-server/api/mcp",
      `${AS}?x=1`,
      `${MCP}?resource=x`,
      "/.well-known/",
      "/.well-known",
    ]) {
      await expectPlainNotFound(await get(`${PRIMARY}${path}`), path);
    }
    await expectPlainNotFound(await get(`https://unknown.example.org${AS}`), "unknown host");
    await expectPlainNotFound(await get(`https://unknown.example.org${REST}`), "unknown host");
  });

  it("reads D1 one time for each request", async () => {
    await setSwitch(0, "oauth", true);
    await setSwitch(primaryId, "mcp", true);
    for (const [url, method, status] of [
      [`${PRIMARY}${AS}`, "GET", 200],
      [`${PRIMARY}${MCP}`, "GET", 200],
      [`${OTHER}${REST}`, "HEAD", 200],
      [`${OTHER}${MCP}`, "GET", 404],
      [`${OTHER}/.well-known/openid-configuration`, "GET", 404],
      [`${OTHER}${AS}`, "POST", 405],
      [`https://unknown.example.org${AS}`, "GET", 404],
    ] as const) {
      const counting = countingDb();
      const res = await handleRequest(
        new Request(url, { method }),
        { ...env, DB: counting.db } as AppEnv,
        createExecutionContext(),
      );
      expect(res.status, url).toBe(status);
      expect(counting.calls(), url).toBe(1);
    }
  });

  it("names the request's protocol and port in local mode", async () => {
    await resetDb();
    const local = await seedDomain({ hostname: "localhost", is_primary: 1 });
    const two = await seedDomain({ hostname: "two.localhost" });
    await setSwitch(0, "oauth", true);
    await setSwitch(local, "mcp", true);
    await setSwitch(two, "mcp", true);
    const localEnv = { ...env, PRIMARY_DOMAIN: "localhost" } as AppEnv;
    const read = async (url: string) => {
      const res = await handleRequest(new Request(url), localEnv, createExecutionContext());
      expect(res.status, url).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };
    const as = await read(`http://localhost:8787${AS}`);
    expect(as.issuer).toBe("http://localhost:8787");
    expect(as.token_endpoint).toBe("http://localhost:8787/api/oauth/token");
    const res = await read(`http://two.localhost:8787${MCP}`);
    expect(res.resource).toBe("http://two.localhost:8787/api/mcp");
    expect(res.authorization_servers).toEqual(["http://localhost:8787"]);
  });
});
