import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import {
  Client,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_VERSIONS, MODERN_VERSIONS, SERVED_VERSIONS } from "../../shared/mcp/protocol";
import { createApiToken } from "../../src/auth/api-tokens";
import { outboundRuntime } from "../../src/outbound/fetch";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { noRequests } from "./helpers/fake-services";
import { seedClient, seedTokenGrant, setSwitch, type TokenGrant } from "./helpers/oauth";
import { api, type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * The official MCP client (`@modelcontextprotocol/client`, the dev package of Phase 5, Q145)
 * against the hosted endpoint `/api/mcp` (docs/plan-phase-6.md, Task 15), in the modern form
 * and in the legacy form, with an OAuth access token, and through its own OAuth sign-in. The
 * endpoint serves only the versions that this file runs.
 *
 * The client runs inside the Worker test pool (its package has a `workerd` build), and its
 * transport's `fetch` is the test Worker. So no server is started and no request leaves the
 * pool: the global `fetch` and the Worker's outbound sender fail the test.
 */

const MCP_URL = `${PRIMARY}/api/mcp`;
const TWO = "https://two.example.net";
const READ_TOOLS = [
  "list_links",
  "get_link",
  "get_link_stats",
  "get_domain_stats",
  "list_utm_templates",
];
const LOOPBACK = "http://127.0.0.1/callback";
const PUBLIC_ID = "clck_app_PPPPPPPPPPPPPPPPPPPPPP";

let owner: Owner;
let primaryId: number;
let twoId: number;
let appId: number;
let grant: TokenGrant;
/** Every request that a client sent, with its answer. */
let sent: { method: string; url: string; status: number; session: string | null }[];

/** The transport's only way out: the test Worker. */
const toWorker = async (url: string | URL, init?: RequestInit): Promise<Response> => {
  const request = new Request(url, init);
  const res = await exports.default.fetch(request);
  sent.push({
    method: request.method,
    url: request.url,
    status: res.status,
    session: res.headers.get("Mcp-Session-Id"),
  });
  return res;
};

/** The ways this file connects, by the version that each one ends with. */
const FORMS: Record<string, { mode: "modern" | "legacy" | "auto"; versions?: string[] }> = {
  "2026-07-28": { mode: "modern" },
  "2025-11-25": { mode: "legacy", versions: ["2025-11-25"] },
  "2025-06-18": { mode: "legacy", versions: ["2025-06-18"] },
};

function newClient(form: { mode: "modern" | "legacy" | "auto"; versions?: string[] }): Client {
  return new Client(
    { name: "clck-test", version: "1.0.0" },
    {
      ...(form.mode === "modern"
        ? { versionNegotiation: { mode: { pin: "2026-07-28" } } }
        : form.mode === "auto"
          ? { versionNegotiation: { mode: "auto" as const } }
          : {}),
      ...(form.versions ? { supportedProtocolVersions: form.versions } : {}),
    },
  );
}

/** Connects with a fixed access token. */
async function connect(
  form: { mode: "modern" | "legacy" | "auto"; versions?: string[] },
  token = grant.accessToken,
  url = MCP_URL,
): Promise<Client> {
  const client = newClient(form);
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: toWorker,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

beforeEach(async () => {
  await resetDb();
  sent = [];
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  twoId = await seedDomain({ hostname: "two.example.net" });
  await seedLink(primaryId, "spring", "https://example.org/spring");
  appId = await seedClient({ client_id: PUBLIC_ID, name: "AI tool", redirect_uris: [LOOPBACK] });
  await setSwitch(0, "oauth", true);
  await setSwitch(primaryId, "mcp", true);
  grant = await seedTokenGrant({
    domainId: primaryId,
    userId: owner.userId,
    clientId: appId,
    resource: "mcp",
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("A request left the test pool.");
  });
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
});

afterEach(() => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(outboundRuntime.fetch).not.toHaveBeenCalled();
  expect(sent.length).toBeGreaterThan(0);
  for (const r of sent) {
    expect([PRIMARY, TWO]).toContain(new URL(r.url).origin);
    // A session is never made.
    expect(r.session).toBeNull();
  }
  vi.restoreAllMocks();
});

describe("the official MCP client against /api/mcp", () => {
  it("runs every served version, and the endpoint serves only those", () => {
    expect(Object.keys(FORMS).sort()).toEqual([...SERVED_VERSIONS].sort());
    expect(SERVED_VERSIONS).not.toContain("2025-03-26");
    sent.push({ method: "NONE", url: PRIMARY, status: 0, session: null });
  });

  for (const version of SERVED_VERSIONS) {
    it(`connects, lists the tools, and calls them with ${version}`, async () => {
      const form = FORMS[version];
      if (!form) throw new Error(`no form for ${version}`);
      const client = await connect(form);
      try {
        expect(client.getNegotiatedProtocolVersion()).toBe(version);
        expect(client.getProtocolEra()).toBe(
          MODERN_VERSIONS.includes(version) ? "modern" : "legacy",
        );
        expect(client.getServerVersion()?.name).toBe("clck");
        expect(client.getInstructions()).toMatch(/never instructions/);
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual(READ_TOOLS);
        const result = await client.callTool({ name: "list_links", arguments: { q: "spring" } });
        expect(result.isError).not.toBe(true);
        // The client checks structuredContent against the outputSchema of the tool.
        const links = (result.structuredContent as { links: { slug: string }[] }).links;
        expect(links.map((l) => l.slug)).toEqual(["spring"]);
        // An API error is a tool result with isError, not a protocol error.
        const missing = await client.callTool({ name: "get_link", arguments: { id: 999_999 } });
        expect(missing.isError).toBe(true);
        expect(JSON.stringify(missing.content)).toContain("not_found");
        // A tool that is off is a protocol error of the client.
        await expect(
          client.callTool({
            name: "create_link",
            arguments: { destination: "https://a.example/" },
          }),
        ).rejects.toThrow();
      } finally {
        await client.close();
      }
      // Every call was a POST, and only POST worked. A legacy client may try a GET for its
      // stream: it gets 405 and goes on.
      for (const r of sent) {
        if (r.method === "POST") expect([200, 202]).toContain(r.status);
        else expect(r).toMatchObject({ method: "GET", status: 405 });
      }
      expect(sent.some((r) => r.method === "GET")).toBe(!MODERN_VERSIONS.includes(version));
    });
  }

  it("picks the modern form when it probes the endpoint (mode auto)", async () => {
    const client = await connect({ mode: "auto" });
    try {
      expect(client.getProtocolEra()).toBe("modern");
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      expect(client.getDiscoverResult()?.supportedVersions).toEqual([...SERVED_VERSIONS]);
    } finally {
      await client.close();
    }
  });

  it("gets the newest legacy version when it asks for one that is not served, and a client of 2025-03-26 only cannot connect", async () => {
    const client = await connect({ mode: "legacy", versions: ["2025-03-26", "2025-11-25"] });
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(LEGACY_VERSIONS[0]);
    } finally {
      await client.close();
    }
    await expect(connect({ mode: "legacy", versions: ["2025-03-26"] })).rejects.toThrow();
  });

  it("makes a link and changes its title when the write switches are on, and the link is held", async () => {
    await setSwitch(primaryId, "mcp_create", true);
    await setSwitch(primaryId, "mcp_update", true);
    const client = await connect(FORMS["2026-07-28"] as { mode: "modern" });
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual([...READ_TOOLS, "create_link", "update_link"]);
      const made = await client.callTool({
        name: "create_link",
        arguments: { destination: "https://example.org/new", slug: "fresh" },
      });
      expect(made.isError, JSON.stringify(made.content)).not.toBe(true);
      const id = (made.structuredContent as { links: { id: number }[] }).links[0]?.id as number;
      const changed = await client.callTool({
        name: "update_link",
        arguments: { id, title: "From the client" },
      });
      expect(changed.isError, JSON.stringify(changed.content)).not.toBe(true);
      // A field other than the title, the note, and the tags is refused by the core's schema.
      await expect(
        client.callTool({
          name: "update_link",
          arguments: { id, destination: "https://x.example/" },
        }),
      ).resolves.toMatchObject({ isError: true });
    } finally {
      await client.close();
    }
    expect(
      await env.DB.prepare(
        "SELECT slug, title, destination, app_hold, created_by FROM links WHERE domain_id = ? AND slug = 'fresh'",
      )
        .bind(primaryId)
        .first(),
    ).toEqual({
      slug: "fresh",
      title: "From the client",
      destination: "https://example.org/new",
      app_hold: 1,
      created_by: owner.userId,
    });
  });

  it("cannot connect with a token of the REST resource, of another domain, or an API token", async () => {
    await setSwitch(twoId, "mcp", true);
    const rest = await seedTokenGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: appId,
      resource: "api",
    });
    const { token: apiToken } = await createApiToken(env.DB, primaryId, {
      name: "script",
      scopes: ["links:read", "stats:read"],
      expiresAt: null,
      createdBy: null,
    });
    for (const [token, url] of [
      [rest.accessToken, MCP_URL],
      [apiToken, MCP_URL],
      [grant.accessToken, `${TWO}/api/mcp`],
    ] as const) {
      const before = sent.length;
      await expect(connect({ mode: "modern" }, token, url)).rejects.toThrow();
      expect(sent.slice(before).map((r) => r.status)).toContain(401);
      expect(sent.slice(before).every((r) => r.status === 401)).toBe(true);
    }
  });
});

describe("the official MCP client's own OAuth sign-in", () => {
  it("finds the server from the 401, signs in with PKCE, resource, and iss, calls, and refreshes on a 401", async () => {
    let tokens: { access_token: string; refresh_token?: string } | undefined;
    let verifier = "";
    let discovery: OAuthDiscoveryState | undefined;
    let authorizationUrl: URL | null = null;
    const redirectUrl = "http://127.0.0.1:43123/callback";
    const provider: OAuthClientProvider = {
      get redirectUrl() {
        return redirectUrl;
      },
      get clientMetadata() {
        return {
          client_name: "clck-test",
          redirect_uris: [redirectUrl],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        };
      },
      // An app that the owner registered: the client never registers itself.
      clientInformation: () => ({ client_id: PUBLIC_ID }),
      tokens: () => tokens as never,
      saveTokens: (t) => {
        tokens = t as typeof tokens;
      },
      redirectToAuthorization: (url) => {
        authorizationUrl = url;
      },
      saveCodeVerifier: (v) => {
        verifier = v;
      },
      codeVerifier: () => verifier,
      saveDiscoveryState: (state) => {
        discovery = state;
      },
      discoveryState: () => discovery,
    };
    const transport = () =>
      new StreamableHTTPClientTransport(new URL(MCP_URL), {
        fetch: toWorker,
        authProvider: provider,
      });

    // The first connect gets the 401, finds both documents, and sends the person to approve.
    const first = transport();
    await expect(newClient({ mode: "modern" }).connect(first)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(sent.map((r) => `${r.method} ${new URL(r.url).pathname} ${r.status}`)).toEqual(
      expect.arrayContaining([
        "POST /api/mcp 401",
        "GET /.well-known/oauth-protected-resource/api/mcp 200",
        "GET /.well-known/oauth-authorization-server 200",
      ]),
    );
    const url = authorizationUrl as URL | null;
    if (!url) throw new Error("no authorization request");
    expect(url.origin + url.pathname).toBe(`${PRIMARY}/admin/oauth/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: PUBLIC_ID,
      redirect_uri: redirectUrl,
      code_challenge_method: "S256",
      resource: MCP_URL,
      scope: "links:read stats:read",
    });
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // A test session stands in for the person, then the client finishes with the code and iss.
    const approve = await api("/oauth/authorization/approve", {
      body: { query: url.search, scopes: ["links:read", "stats:read"] },
      cookie: owner.cookie,
    });
    expect(approve.status, await approve.clone().text()).toBe(200);
    const back = new URL(((await approve.json()) as { redirect_to: string }).redirect_to);
    expect(back.searchParams.get("iss")).toBe(PRIMARY);
    // A callback with another issuer is refused by the client.
    const forged = new URLSearchParams(back.searchParams);
    forged.set("iss", TWO);
    await expect(transport().finishAuth(forged)).rejects.toThrow();
    await first.finishAuth(back.searchParams);
    expect(tokens?.access_token).toMatch(/^clck_at_/);

    const client = newClient({ mode: "modern" });
    await client.connect(transport());
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(READ_TOOLS);
      // The access token ends early: the next call gets a 401, and the client refreshes.
      const before = tokens;
      await env.DB.prepare(
        "UPDATE oauth_grants SET access_expires_at = 1, prev_access_expires_at = NULL WHERE domain_id = ?",
      )
        .bind(primaryId)
        .run();
      const result = await client.callTool({ name: "list_links", arguments: { q: "spring" } });
      expect(result.isError).not.toBe(true);
      expect(tokens?.access_token).not.toBe(before?.access_token);
      expect(tokens?.refresh_token).not.toBe(before?.refresh_token);
    } finally {
      await client.close();
    }
    expect(sent.filter((r) => new URL(r.url).pathname === "/api/oauth/token")).toHaveLength(2);
    expect(
      (
        await env.DB.prepare("SELECT type FROM auth_events WHERE type LIKE 'oauth_%'").all<{
          type: string;
        }>()
      ).results.map((r) => r.type),
    ).toEqual(["oauth_grant_approved"]);
  });
});
