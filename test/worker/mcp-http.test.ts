import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { SERVED_VERSIONS } from "../../shared/mcp/protocol";
import { TOOL_NAMES } from "../../shared/mcp/tools";
import { handleRequest } from "../../src/app";
import { createApiToken } from "../../src/auth/api-tokens";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain } from "./helpers/db";
import {
  oauthSnapshot,
  seedClient,
  seedMember,
  seedOwner,
  seedTokenGrant,
  setSwitch,
  type TokenGrant,
} from "./helpers/oauth";
import { readMeter } from "./helpers/reports";

/**
 * The hosted MCP endpoint, transport and protocol (docs/plan-phase-6.md, Task 10): the
 * switches, the method, the `Origin`, the token, the form of each request and its headers, and
 * the session of the core. The tools themselves are Task 11 (test/worker/mcp-tools.test.ts).
 */

const PRIMARY = "https://links.example.com";
const TWO = "https://two.example.net";
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

let primaryId: number;
let twoId: number;
let ownerId: number;
let appId: number;
let owner: TokenGrant;

type Json = Record<string, unknown>;

interface Send {
  token?: string | null;
  host?: string;
  method?: string;
  headers?: Record<string, string | null>;
  /** The raw body, in place of the JSON of the message. */
  raw?: string;
}

/** A modern request: the version and the capabilities in `_meta`. */
const modern = (id: number | string, method: string, params: Json = {}) => ({
  jsonrpc: "2.0",
  id,
  method,
  params: { ...params, _meta: META },
});

/** A legacy request: no `_meta`. */
const legacy = (id: number | string, method: string, params?: Json) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params ? { params } : {}),
});

/** The headers of a message: the modern ones for a modern message. */
function headersOf(message: unknown, o: Send): Headers {
  const h = new Headers({ "Content-Type": "application/json" });
  const token = o.token === undefined ? owner.accessToken : o.token;
  if (token !== null) h.set("Authorization", `Bearer ${token}`);
  const m = message as { method?: string; params?: { name?: unknown; _meta?: Json } };
  if (m?.params?._meta) {
    h.set("MCP-Protocol-Version", "2026-07-28");
    if (typeof m.method === "string") h.set("Mcp-Method", m.method);
    if (m.method === "tools/call" && typeof m.params.name === "string") {
      h.set("Mcp-Name", m.params.name);
    }
  }
  for (const [k, v] of Object.entries(o.headers ?? {})) {
    if (v === null) h.delete(k);
    else h.set(k, v);
  }
  return h;
}

function request(message: unknown, o: Send = {}): Request {
  const method = o.method ?? "POST";
  return new Request(`${o.host ?? PRIMARY}/api/mcp`, {
    method,
    headers: headersOf(message, o),
    body: method === "POST" || method === "PUT" ? (o.raw ?? JSON.stringify(message)) : undefined,
  });
}

const send = (message: unknown, o: Send = {}) => exports.default.fetch(request(message, o));

/** A request through the router with a metered database. */
async function metered(message: unknown, o: Send = {}) {
  const meter = readMeter();
  const ctx = createExecutionContext();
  const res = await handleRequest(request(message, o), { ...env, DB: meter.db } as AppEnv, ctx);
  await waitOnExecutionContext(ctx);
  return { res, meter };
}

/** No answer of the endpoint sets a cookie, has a CORS header, or is a stream. */
function plainAnswer(res: Response): void {
  expect(res.headers.get("Set-Cookie")).toBeNull();
  expect(res.headers.get("Mcp-Session-Id")).toBeNull();
  for (const [name] of res.headers) expect(name.toLowerCase()).not.toMatch(/^access-control-/);
  expect(res.headers.get("Content-Type") ?? "").not.toContain("text/event-stream");
}

/** A JSON answer: its status, `application/json`, and its body. */
async function answer(res: Response, status: number): Promise<Json> {
  plainAnswer(res);
  const text = await res.text();
  expect(res.status, text).toBe(status);
  expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
  return JSON.parse(text) as Json;
}

const errorOf = (body: Json) => body.error as { code: number; message: string; data?: Json };

beforeEach(async () => {
  await resetDb();
  primaryId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
  twoId = await seedDomain({ hostname: "two.example.net" });
  ownerId = await seedOwner();
  appId = await seedClient({ name: "Claude", members: 1 });
  await setSwitch(0, "oauth", true);
  await setSwitch(primaryId, "mcp", true);
  await setSwitch(twoId, "mcp", true);
  owner = await seedTokenGrant({
    domainId: primaryId,
    userId: ownerId,
    clientId: appId,
    resource: "mcp",
  });
});

describe("the switches, the method, and the Origin", () => {
  it("answers 404 for every method while oauth or the domain's mcp is off", async () => {
    for (const [domainId, key] of [
      [0, "oauth"],
      [primaryId, "mcp"],
    ] as const) {
      await setSwitch(domainId, key, false);
      for (const method of ["POST", "GET", "DELETE"]) {
        const res = await send(modern(1, "server/discover"), { method });
        expect(res.status, `${key} ${method}`).toBe(404);
        plainAnswer(res);
      }
      await setSwitch(domainId, key, true);
    }
    // The other domain keeps its own switch.
    await setSwitch(twoId, "mcp", false);
    expect((await send(modern(1, "server/discover"), { host: TWO })).status).toBe(404);
    // An unknown host.
    expect(
      (await send(modern(1, "server/discover"), { host: "https://nope.example" })).status,
    ).toBe(404);
  });

  it("answers GET, DELETE, and every other method with 405 and Allow: POST", async () => {
    for (const method of ["GET", "DELETE", "PUT", "HEAD", "OPTIONS"]) {
      const res = await send(modern(1, "server/discover"), { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      plainAnswer(res);
    }
  });

  it("refuses an Origin of another site with 403 before the token is read", async () => {
    for (const origin of ["https://evil.example", "null", TWO, "http://links.example.com"]) {
      // No token at all: still 403, not 401.
      const res = await send(modern(1, "server/discover"), {
        token: null,
        headers: { Origin: origin },
      });
      const body = await answer(res, 403);
      expect(body.id).toBeUndefined();
      expect(errorOf(body).code).toBe(-32600);
    }
    // The domain's own origin, and no Origin, go on.
    await answer(await send(modern(1, "server/discover"), { headers: { Origin: PRIMARY } }), 200);
    await answer(await send(modern(1, "server/discover")), 200);
  });
});

describe("the token", () => {
  const metadata = (host: string) =>
    `resource_metadata="${host}/.well-known/oauth-protected-resource/api/mcp"`;

  it("answers a request without a token with the 401 that starts sign-in, whatever its body", async () => {
    for (const raw of [JSON.stringify(modern(1, "server/discover")), "not json", "[]"]) {
      const res = await send(null, { token: null, raw });
      expect(res.status).toBe(401);
      plainAnswer(res);
      expect(res.headers.get("WWW-Authenticate")).toBe(
        `Bearer ${metadata(PRIMARY)}, scope="links:read stats:read"`,
      );
    }
    // With a write switch on, the scope names links:write too.
    await setSwitch(primaryId, "mcp_update", true);
    const res = await send(modern(1, "server/discover"), { token: null });
    expect(res.headers.get("WWW-Authenticate")).toBe(
      `Bearer ${metadata(PRIMARY)}, scope="links:read stats:read links:write"`,
    );
    // Another scheme is no bearer token.
    const basic = await send(modern(1, "server/discover"), {
      token: null,
      headers: { Authorization: "Basic YTpi" },
    });
    expect(basic.headers.get("WWW-Authenticate")).not.toContain("invalid_token");
  });

  it("answers a token of another domain, of the REST resource, and an API token with 401 invalid_token, never 403", async () => {
    const two = await seedTokenGrant({
      domainId: twoId,
      userId: ownerId,
      clientId: appId,
      resource: "mcp",
    });
    const restGrant = await seedTokenGrant({
      domainId: primaryId,
      userId: ownerId,
      clientId: appId,
      resource: "api",
    });
    const apiToken = (
      await createApiToken(env.DB, primaryId, {
        name: "t",
        scopes: ["links:read", "links:write", "stats:read"],
        expiresAt: null,
        createdBy: null,
      })
    ).token;
    const wrong = `${owner.accessToken.slice(0, -1)}${owner.accessToken.endsWith("x") ? "y" : "x"}`;
    expect(wrong).not.toBe(owner.accessToken);
    for (const [token, label] of [
      [two.accessToken, "another domain"],
      [restGrant.accessToken, "the REST resource"],
      [apiToken, "an API token"],
      [owner.refreshToken, "a refresh token"],
      [wrong, "a wrong secret"],
      ["clck_at_nope", "a broken token"],
    ] as const) {
      const before = await oauthSnapshot();
      const res = await send(modern(1, "tools/list"), { token });
      expect(res.status, label).toBe(401);
      expect(res.headers.get("WWW-Authenticate"), label).toBe(
        `Bearer ${metadata(PRIMARY)}, error="invalid_token", scope="links:read stats:read"`,
      );
      expect(await oauthSnapshot(), label).toBe(before);
    }
    // The token of the other domain works there.
    await answer(await send(modern(1, "tools/list"), { token: two.accessToken, host: TWO }), 200);
  });

  it("answers a token whose user has no role now, or whose app is closed to members, with 401", async () => {
    const member = await seedMember("m@example.com", { [primaryId]: "viewer" });
    const grant = await seedTokenGrant({
      domainId: primaryId,
      userId: member,
      clientId: appId,
      resource: "mcp",
      scopes: "links:read stats:read",
    });
    await answer(await send(modern(1, "tools/list"), { token: grant.accessToken }), 200);
    await env.DB.prepare("UPDATE oauth_clients SET members = 0 WHERE id = ?").bind(appId).run();
    expect((await send(modern(1, "tools/list"), { token: grant.accessToken })).status).toBe(401);
    // The owner's grant of the same app goes on.
    await answer(await send(modern(1, "tools/list")), 200);
    await env.DB.prepare("UPDATE oauth_clients SET members = 1 WHERE id = ?").bind(appId).run();
    await env.DB.prepare("DELETE FROM user_domains WHERE user_id = ?").bind(member).run();
    expect((await send(modern(1, "tools/list"), { token: grant.accessToken })).status).toBe(401);
  });
});

describe("the body and the form of a request", () => {
  it("refuses another content type with 415, a body over 256 KB with 413, and a body that is not JSON with 400", async () => {
    const body = await answer(
      await send(modern(1, "server/discover"), { headers: { "Content-Type": "text/plain" } }),
      415,
    );
    expect(errorOf(body).code).toBe(-32600);
    const big = { ...modern(1, "server/discover"), pad: "x".repeat(257 * 1024) };
    await answer(await send(big), 413);
    // 256 KB is still read.
    const fits = { ...modern(1, "server/discover"), pad: "" };
    fits.pad = "x".repeat(256 * 1024 - JSON.stringify(fits).length);
    await answer(await send(fits), 200);
    for (const raw of ["{", "", "\u0000"]) {
      const res = await send(null, { raw, headers: { "MCP-Protocol-Version": "2026-07-28" } });
      const parsed = await answer(res, 400);
      expect(errorOf(parsed).code).toBe(-32700);
      expect(parsed.id).toBeUndefined();
    }
    // Bytes that are not UTF-8.
    const bad = new Request(`${PRIMARY}/api/mcp`, {
      method: "POST",
      headers: headersOf(modern(1, "server/discover"), {}),
      body: new Uint8Array([0x7b, 0xff, 0x7d]),
    });
    expect(errorOf(await answer(await exports.default.fetch(bad), 400)).code).toBe(-32700);
  });

  it("refuses a batch with 400 and -32600", async () => {
    const body = await answer(await send([modern(1, "tools/list"), modern(2, "tools/list")]), 400);
    expect(errorOf(body).code).toBe(-32600);
    expect(body.id).toBeUndefined();
  });

  it("refuses a modern request with each header missing or different with 400 and -32020", async () => {
    const call = modern(5, "tools/call", { name: "get_link", arguments: { id: 1 } });
    for (const [headers, label] of [
      [{ "MCP-Protocol-Version": null }, "no version"],
      [{ "Mcp-Method": null }, "no method"],
      [{ "Mcp-Name": null }, "no name"],
      [{ "Mcp-Method": "tools/list" }, "other method"],
      [{ "Mcp-Name": "list_links" }, "other name"],
      [{ "Mcp-Name": `=?base64?${btoa("list_links")}?=` }, "other name in Base64"],
    ] as const) {
      const before = await oauthSnapshot();
      const res = await send(call, { headers: headers as Record<string, string | null> });
      const body = await answer(res, 400);
      expect(errorOf(body).code, label).toBe(-32020);
      expect(body.id, label).toBe(5);
      expect(await oauthSnapshot(), label).toBe(before);
    }
  });

  it("decodes Mcp-Name in the Base64 form before it compares it", async () => {
    const call = modern(5, "tools/call", { name: "get_link", arguments: { id: 1 } });
    const res = await send(call, { headers: { "Mcp-Name": `=?base64?${btoa("get_link")}?=` } });
    const body = await answer(res, 200);
    expect(body.result).toBeDefined();
  });

  it("answers a version that is not served with 400 and supported", async () => {
    for (const version of ["2025-03-26", "1900-01-01"]) {
      const res = await send(legacy(1, "tools/list"), {
        headers: { "MCP-Protocol-Version": version },
      });
      const error = errorOf(await answer(res, 400));
      expect(error.code).toBe(-32022);
      expect(error.data).toEqual({ supported: [...SERVED_VERSIONS], requested: version });
    }
  });

  it("answers a request with no version header that is not initialize with 400", async () => {
    const error = errorOf(await answer(await send(legacy(1, "tools/list")), 400));
    expect(error.code).toBe(-32020);
    expect(error.data).toEqual({ supported: [...SERVED_VERSIONS] });
  });

  it("answers an unknown modern method with 404 and -32601, and a modern ping too", async () => {
    for (const method of ["resources/list", "subscriptions/listen", "ping", "initialize/x"]) {
      const error = errorOf(await answer(await send(modern(1, method)), 404));
      expect(error.code, method).toBe(-32601);
    }
  });
});

describe("the two forms", () => {
  it("serves server/discover in the modern form, with the versions and no session", async () => {
    const body = await answer(await send(modern("d", "server/discover")), 200);
    expect(body.id).toBe("d");
    expect(body.result).toMatchObject({
      resultType: "complete",
      supportedVersions: [...SERVED_VERSIONS],
      capabilities: { tools: {} },
      ttlMs: 300_000,
      cacheScope: "public",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "clck" } },
    });
  });

  it("answers initialize with a served version and no Mcp-Session-Id, and ignores one that is sent", async () => {
    for (const [asked, given] of [
      ["2025-11-25", "2025-11-25"],
      ["2025-06-18", "2025-06-18"],
      ["2024-11-05", "2025-11-25"],
    ]) {
      const res = await send(
        legacy(1, "initialize", {
          protocolVersion: asked,
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        }),
        { headers: { "Mcp-Session-Id": "abc" } },
      );
      const body = await answer(res, 200);
      expect((body.result as Json).protocolVersion).toBe(given);
      expect((body.result as Json).capabilities).toEqual({ tools: {} });
    }
  });

  it("answers a legacy notification with 202 and no body, never -32020", async () => {
    for (const message of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
      { jsonrpc: "2.0", method: "notifications/unknown" },
      { jsonrpc: "2.0", id: 9, result: {} },
    ]) {
      const res = await send(message, { headers: { "MCP-Protocol-Version": "2025-11-25" } });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("");
      plainAnswer(res);
    }
    // A notification without a token still gets the 401.
    const res = await send(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { token: null, headers: { "MCP-Protocol-Version": "2025-11-25" } },
    );
    expect(res.status).toBe(401);
  });

  it("serves a legacy tools/list with the legacy header and no Mcp-Method, and a legacy ping", async () => {
    for (const version of ["2025-11-25", "2025-06-18"]) {
      const headers = { "MCP-Protocol-Version": version };
      const list = await answer(await send(legacy(1, "tools/list"), { headers }), 200);
      const result = list.result as { tools: { name: string }[]; resultType?: string };
      expect(result.tools.map((t) => t.name)).toEqual(TOOL_NAMES.slice(0, 5));
      expect(result.resultType).toBeUndefined();
      expect((await answer(await send(legacy(2, "ping"), { headers }), 200)).result).toEqual({});
      // An unknown legacy method: -32601 with HTTP 200.
      const unknown = await answer(await send(legacy(3, "resources/list"), { headers }), 200);
      expect(errorOf(unknown).code).toBe(-32601);
    }
  });
});

describe("the tools that the list shows", () => {
  const names = async (token: string) => {
    const body = await answer(await send(modern(1, "tools/list"), { token }), 200);
    const result = body.result as { tools: { name: string }[]; cacheScope: string };
    expect(result.cacheScope).toBe("private");
    return result.tools.map((t) => t.name);
  };

  it("shows only what the switches, the scopes of the grant, and the role allow now", async () => {
    const READ = [
      "list_links",
      "get_link",
      "get_link_stats",
      "get_domain_stats",
      "list_utm_templates",
    ];
    expect(await names(owner.accessToken)).toEqual(READ);
    await setSwitch(primaryId, "mcp_create", true);
    expect(await names(owner.accessToken)).toEqual([...READ, "create_link"]);
    await setSwitch(primaryId, "mcp_update", true);
    expect(await names(owner.accessToken)).toEqual([...READ, "create_link", "update_link"]);
    // A grant with stats:read only.
    const stats = await seedTokenGrant({
      domainId: primaryId,
      userId: ownerId,
      clientId: appId,
      resource: "mcp",
      scopes: "stats:read",
    });
    expect(await names(stats.accessToken)).toEqual(["get_link_stats", "get_domain_stats"]);
    // A viewer whose grant has links:write never lists a write tool.
    const viewer = await seedMember("v@example.com", { [primaryId]: "viewer" });
    const v = await seedTokenGrant({
      domainId: primaryId,
      userId: viewer,
      clientId: appId,
      resource: "mcp",
    });
    expect(await names(v.accessToken)).toEqual(READ);
    // An editor with links:write lists both.
    await env.DB.prepare("UPDATE user_domains SET role = 'editor' WHERE user_id = ?")
      .bind(viewer)
      .run();
    expect(await names(v.accessToken)).toEqual([...READ, "create_link", "update_link"]);
  });
});

describe("what a request that is not counted costs", () => {
  it("server/discover, initialize, ping, tools/list, and a notification write no row and add no unit", async () => {
    const legacyHeaders = { headers: { "MCP-Protocol-Version": "2025-11-25" } };
    const before = await oauthSnapshot();
    for (const [message, o] of [
      [modern(1, "server/discover"), {}],
      [legacy(2, "initialize", { protocolVersion: "2025-11-25", capabilities: {} }), {}],
      [legacy(3, "ping"), legacyHeaders],
      [modern(4, "tools/list"), {}],
      [legacy(5, "tools/list"), legacyHeaders],
      [{ jsonrpc: "2.0", method: "notifications/initialized" }, legacyHeaders],
    ] as const) {
      const { res, meter } = await metered(message, o);
      expect(res.status).toBeLessThan(300);
      expect(meter.rowsWritten).toBe(0);
      // Two D1 calls: the domain with the switches, and the grant.
      expect(meter.log).toHaveLength(2);
      expect(meter.rowsRead).toBeLessThan(30);
    }
    expect(await oauthSnapshot()).toBe(before);
  });

  it("a refused request writes nothing", async () => {
    const wrong = `${owner.accessToken.slice(0, -1)}${owner.accessToken.endsWith("y") ? "x" : "y"}`;
    expect(wrong).not.toBe(owner.accessToken);
    const before = await oauthSnapshot();
    const { meter } = await metered(modern(1, "tools/list"), { token: wrong });
    expect(meter.rowsWritten).toBe(0);
    expect(await oauthSnapshot()).toBe(before);
  });
});

describe("what an answer holds", () => {
  it("never holds the token, and is escaped by the core", async () => {
    const body = await (await send(modern(owner.accessToken, "tools/list"))).text();
    expect(body).not.toContain(owner.accessToken);
    expect(body).toContain("[redacted]");
    const res = await send(modern("‮id", "server/discover"));
    const text = await res.text();
    expect(text).not.toContain("‮");
    expect(JSON.parse(text).id).toBe("‮id");
  });
});
