import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { apiV1 } from "../../src/routes/api-v1/index";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { authorizeQuery, CHALLENGE, seedClient, seedTokenGrant, setSwitch } from "./helpers/oauth";
import {
  api,
  type Member,
  memberSession,
  type Owner,
  PRIMARY,
  setupOwner,
} from "./helpers/request";

/**
 * Roles and grants (docs/plan-phase-6.md, Tasks 6 and 8, Q161, Q164): a grant never has a
 * scope that its user's role does not have, when it is approved and when it is used; a user
 * with no role on a domain gets the same answer as for a domain that does not exist; only the
 * owner approves an app that is not open to members.
 */

let owner: Owner;
let primaryId: number;
let twoId: number;
let appId: number;
let viewer: Member;
let editor: Member;
let stranger: Member;

const CLIENT = "clck_app_RRRRRRRRRRRRRRRRRRRRRR";
const CALLBACK = "https://app.example/callback";

const q = (over: Record<string, string | null> = {}) =>
  authorizeQuery(
    {
      response_type: "code",
      client_id: CLIENT,
      redirect_uri: CALLBACK,
      scope: "links:read stats:read links:write",
      state: "s1",
      resource: `${PRIMARY}/api/v1`,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    },
    over,
  );

const read = (query: string, cookie: string) => api(`/oauth/authorization?${query}`, { cookie });
const approve = (query: string, scopes: string[], cookie: string) =>
  api("/oauth/authorization/approve", { body: { query, scopes }, cookie });
const grants = async () =>
  (
    await env.DB.prepare("SELECT user_id, scopes FROM oauth_grants ORDER BY id").all<{
      user_id: number;
      scopes: string;
    }>()
  ).results;

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  twoId = await seedDomain({ hostname: "two.example.net" });
  appId = await seedClient({
    client_id: CLIENT,
    name: "Zapier",
    members: 1,
    redirect_uris: [CALLBACK],
  });
  await setSwitch(0, "oauth", true);
  viewer = await memberSession("viewer@example.com", { [primaryId]: "viewer" });
  editor = await memberSession("editor@example.com", { [primaryId]: "editor" });
  stranger = await memberSession("stranger@example.com", { [twoId]: "editor" });
});

describe("a grant never exceeds the user's role (approve)", () => {
  it("shows links:write as not allowed to a viewer, and refuses it with 403 and no grant", async () => {
    const screen = (await (await read(q(), viewer.cookie)).json()) as {
      scopes: { scope: string; allowed: boolean }[];
    };
    expect(screen.scopes).toEqual([
      { scope: "links:read", label: "Read links and UTM templates", allowed: true },
      { scope: "stats:read", label: "Read click numbers", allowed: true },
      { scope: "links:write", label: "Make, change, and delete links", allowed: false },
    ]);
    const res = await approve(q(), ["links:read", "links:write"], viewer.cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "scope_not_allowed" } });
    expect(await grants()).toEqual([]);
    // Without links:write, the viewer's approval works.
    expect((await approve(q(), ["links:read", "stats:read"], viewer.cookie)).status).toBe(200);
    expect(await grants()).toEqual([{ user_id: viewer.userId, scopes: "links:read stats:read" }]);
  });

  it("gives links:write to an editor and to the owner", async () => {
    const all = ["links:read", "stats:read", "links:write"];
    expect((await approve(q(), all, editor.cookie)).status).toBe(200);
    expect((await approve(q(), all, owner.cookie)).status).toBe(200);
    expect(await grants()).toEqual([
      { user_id: editor.userId, scopes: "links:read stats:read links:write" },
      { user_id: owner.userId, scopes: "links:read stats:read links:write" },
    ]);
  });

  it("reads the role from D1 for the approve: a role that went down after the read is refused", async () => {
    expect((await read(q(), editor.cookie)).status).toBe(200);
    await env.DB.prepare("UPDATE user_domains SET role = 'viewer' WHERE user_id = ?")
      .bind(editor.userId)
      .run();
    const res = await approve(q(), ["links:write"], editor.cookie);
    expect(res.status).toBe(403);
    expect(await grants()).toEqual([]);
  });
});

describe("who may approve", () => {
  it("gives a user with no role the same answer as for a domain that does not exist", async () => {
    const answers: string[] = [];
    for (const resource of [
      `${PRIMARY}/api/v1`,
      `${PRIMARY}/api/mcp`,
      "https://nothing.example.org/api/v1",
      "https://nothing.example.org/api/mcp",
    ]) {
      const res = await read(q({ resource }), stranger.cookie);
      expect(res.status, resource).toBe(403);
      answers.push(await res.text());
      const app = await approve(q({ resource }), ["links:read"], stranger.cookie);
      expect(app.status, resource).toBe(403);
      answers.push(await app.text());
    }
    expect(new Set(answers).size).toBe(1);
    expect(JSON.parse(answers[0] as string)).toMatchObject({
      error: {
        code: "no_access",
        message: "This install has no such domain, or you have no access to it.",
      },
    });
    expect(await grants()).toEqual([]);
  });

  it("lets only the owner approve an app with members off", async () => {
    await env.DB.prepare("UPDATE oauth_clients SET members = 0 WHERE id = ?").bind(appId).run();
    for (const member of [viewer, editor]) {
      const res = await approve(q(), ["links:read"], member.cookie);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: { code: "owner_only", message: "Only the owner can approve this app." },
      });
    }
    expect((await approve(q(), ["links:read"], owner.cookie)).status).toBe(200);
    expect(await grants()).toEqual([{ user_id: owner.userId, scopes: "links:read" }]);
  });
});

describe("each REST route asks for the role that the admin asks for the same data (Task 8)", () => {
  /**
   * Each REST route with its scope, and the admin route of the same data with the role that the
   * admin asks for it. A new REST route without a row here fails the first test.
   */
  const ROUTES: {
    method: string;
    rest: string;
    admin: string;
    role: "viewer" | "editor";
    body?: unknown;
  }[] = [
    { method: "GET", rest: "/links", admin: "/links", role: "viewer" },
    {
      method: "POST",
      rest: "/links",
      admin: "/links",
      role: "editor",
      body: { destination: "https://example.com/n" },
    },
    {
      method: "POST",
      rest: "/links/bulk",
      admin: "/links",
      role: "editor",
      body: { links: [{ destination: "https://example.com/b" }] },
    },
    { method: "GET", rest: "/links/:id", admin: "/links/:id", role: "viewer" },
    {
      method: "PATCH",
      rest: "/links/:id",
      admin: "/links/:id",
      role: "editor",
      body: { title: "t" },
    },
    { method: "DELETE", rest: "/links/:id", admin: "/links/:id", role: "editor" },
    { method: "GET", rest: "/utm-templates", admin: "/utm-templates", role: "viewer" },
    { method: "GET", rest: "/links/:id/stats", admin: "/links/:id/stats", role: "viewer" },
    { method: "GET", rest: "/stats", admin: "/stats", role: "viewer" },
  ];

  it("has a row for every REST route that needs a token", () => {
    const routes = new Set<string>();
    for (const r of apiV1.routes) {
      if (r.method === "ALL") continue;
      const path = r.path.replace(/^\/api\/v1/, "");
      if (path === "/openapi.json") continue;
      routes.add(`${r.method} ${path}`);
    }
    expect([...routes].sort()).toEqual(ROUTES.map((r) => `${r.method} ${r.rest}`).sort());
  });

  it("gives a viewer's app token no more than the viewer gets in the admin", async () => {
    // A grant with all three scopes, of a user who is a viewer now (an editor before).
    const grant = await seedTokenGrant({
      domainId: primaryId,
      userId: viewer.userId,
      clientId: appId,
    });
    for (const r of ROUTES) {
      const id = await seedLink(
        primaryId,
        `l${Math.random().toString(36).slice(2, 8)}`,
        "https://example.com/",
      );
      const restRes = await exports.default.fetch(
        `${PRIMARY}/api/v1${r.rest.replace(":id", String(id))}`,
        {
          method: r.method,
          headers: {
            Authorization: `Bearer ${grant.accessToken}`,
            ...(r.body ? { "Content-Type": "application/json" } : {}),
          },
          body: r.body ? JSON.stringify(r.body) : undefined,
        },
      );
      const adminRes = await api(`/domains/${primaryId}${r.admin.replace(":id", String(id))}`, {
        method: r.method,
        body: r.body,
        cookie: viewer.cookie,
      });
      const label = `${r.method} ${r.rest}`;
      if (r.role === "viewer") {
        expect(restRes.status, label).toBeLessThan(300);
        expect(adminRes.status, label).toBeLessThan(300);
      } else {
        expect(restRes.status, label).toBe(403);
        expect(((await restRes.json()) as { error: { code: string } }).error.code, label).toBe(
          "forbidden",
        );
        expect(adminRes.status, label).toBe(403);
      }
    }
  });
});
