import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDb, seedDomain } from "./helpers/db";
import { authorizeQuery, CHALLENGE, seedClient, setSwitch } from "./helpers/oauth";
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
