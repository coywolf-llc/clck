import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain } from "./helpers/db";
import { DAY_MS, seedClient, seedGrant, seedTokenGrant, setSwitch } from "./helpers/oauth";
import { readMeter } from "./helpers/reports";
import { api, memberSession, type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * "Connected apps" (docs/plan-phase-6.md, section 3, Task 13): the grant lists and the revoke
 * of the Apps screen. A user sees and revokes only the user's own grants; the owner sees and
 * revokes every grant of a domain. Every change has the `Origin` check of the admin API, and
 * each revoke writes its audit row first, in the batch of the delete.
 */

let owner: Owner;
let primaryId: number;
let twoId: number;
let appId: number;

interface GrantAnswer {
  id: number;
  domainId: number;
  userId: number;
  userEmail: string | null;
  app: { id: number; name: string; kind: string; members: boolean; disabled: boolean };
  resource: string;
  scopes: string[];
  scopesNow: string[];
  roleLimits: boolean;
  appClosed: boolean;
  state: string;
  approvedAt: number;
  lastUsedAt: number | null;
  endsAt: number;
  idleEndsAt: number | null;
}

const list = async (domainId: number, cookie: string, mine = true) => {
  const res = await api(`/domains/${domainId}/oauth/grants${mine ? "?mine=1" : ""}`, { cookie });
  return { res, body: (await res.clone().json()) as { grants: GrantAnswer[]; oauth: boolean } };
};

const revoke = (
  domainId: number,
  grantId: number,
  cookie: string,
  o: { origin?: string | null } = {},
) =>
  api(`/domains/${domainId}/oauth/grants/${grantId}`, { method: "DELETE", body: {}, cookie, ...o });

const grantCount = async () =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants").first<number>("n")) ?? 0;

const revokedEvents = async () =>
  (
    await env.DB.prepare(
      "SELECT user_id, target FROM auth_events WHERE type = 'oauth_grant_revoked' ORDER BY id",
    ).all<{ user_id: number; target: string }>()
  ).results;

/** A request through the router with a metered database: the statements and their rows. */
async function metered(method: string, path: string, cookie: string, body?: unknown) {
  const meter = readMeter();
  const headers: Record<string, string> = { Cookie: cookie, Origin: PRIMARY };
  if (method !== "GET") headers["Content-Type"] = "application/json";
  const res = await handleRequest(
    new Request(`${PRIMARY}/admin/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, DB: meter.db } as AppEnv,
    createExecutionContext(),
  );
  return { res, meter };
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  twoId = await seedDomain({ hostname: "two.example.net" });
  appId = await seedClient({ name: "Claude", members: 1 });
  await setSwitch(0, "oauth", true);
});

describe("the grant lists", () => {
  it("gives every member the member's own grants of the domain, and nothing of others", async () => {
    const editor = await memberSession("ed@example.com", {
      [primaryId]: "editor",
      [twoId]: "viewer",
    });
    const viewer = await memberSession("vi@example.com", { [primaryId]: "viewer" });
    const mine = await seedGrant({
      domainId: primaryId,
      userId: editor.userId,
      clientId: appId,
      name: "e1",
    });
    await seedGrant({ domainId: twoId, userId: editor.userId, clientId: appId, name: "e2" });
    await seedGrant({ domainId: primaryId, userId: viewer.userId, clientId: appId, name: "v1" });
    await seedGrant({ domainId: primaryId, userId: owner.userId, clientId: appId, name: "o1" });

    const ed = await list(primaryId, editor.cookie);
    expect(ed.res.status).toBe(200);
    expect(ed.body.oauth).toBe(true);
    expect(ed.body.grants.map((g) => g.id)).toEqual([mine]);
    expect(ed.body.grants[0]).toMatchObject({
      domainId: primaryId,
      userId: editor.userId,
      userEmail: null,
      app: { id: appId, name: "Claude", kind: "registered", members: true, disabled: false },
      resource: "mcp",
      scopes: ["links:read", "stats:read"],
      scopesNow: ["links:read", "stats:read"],
      roleLimits: false,
      appClosed: false,
      state: "active",
    });
    // The viewer and the owner each get their own only, with mine=1.
    expect((await list(primaryId, viewer.cookie)).body.grants.map((g) => g.userId)).toEqual([
      viewer.userId,
    ]);
    expect((await list(primaryId, owner.cookie)).body.grants.map((g) => g.userId)).toEqual([
      owner.userId,
    ]);
    // The editor's grant on the other domain is listed there, not here.
    expect((await list(twoId, editor.cookie)).body.grants).toHaveLength(1);
  });

  it("gives the owner every grant of the domain with the email of its user, and nobody else", async () => {
    const editor = await memberSession("ed@example.com", { [primaryId]: "editor" });
    await seedGrant({ domainId: primaryId, userId: editor.userId, clientId: appId, name: "e1" });
    await seedGrant({ domainId: primaryId, userId: owner.userId, clientId: appId, name: "o1" });
    await seedGrant({ domainId: twoId, userId: owner.userId, clientId: appId, name: "o2" });
    const all = await list(primaryId, owner.cookie, false);
    expect(all.res.status).toBe(200);
    expect(all.body.grants.map((g) => g.userEmail).sort()).toEqual([
      "ed@example.com",
      "owner@example.com",
    ]);
    expect(all.body.grants.every((g) => g.domainId === primaryId)).toBe(true);
    // An editor and a viewer get 403 for the list of every user.
    const viewer = await memberSession("vi@example.com", { [primaryId]: "viewer" });
    for (const member of [editor, viewer]) {
      const res = (await list(primaryId, member.cookie, false)).res;
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: "forbidden" } });
    }
    // Another value of mine is refused.
    expect(
      (await api(`/domains/${primaryId}/oauth/grants?mine=0`, { cookie: owner.cookie })).status,
    ).toBe(400);
  });

  it("answers 404 for a domain without a role, the same as for a domain that does not exist", async () => {
    const outsider = await memberSession("out@example.com", { [twoId]: "editor" });
    await seedGrant({ domainId: primaryId, userId: owner.userId, clientId: appId, name: "o1" });
    const unknown = await api("/domains/999999/oauth/grants?mine=1", { cookie: outsider.cookie });
    expect(unknown.status).toBe(404);
    for (const path of [
      `/domains/${primaryId}/oauth/grants?mine=1`,
      `/domains/${primaryId}/oauth/grants`,
    ]) {
      const res = await api(path, { cookie: outsider.cookie });
      expect(res.status, path).toBe(404);
      expect(await res.json(), path).toEqual(await unknown.clone().json());
    }
    // Without a session: 401.
    expect((await api(`/domains/${primaryId}/oauth/grants?mine=1`)).status).toBe(401);
  });

  it("says when the role, the app, or the time gives less than the grant shows", async () => {
    const now = Date.now();
    const editor = await memberSession("ed@example.com", { [primaryId]: "editor" });
    const write = "links:read stats:read links:write";
    const g1 = await seedGrant({
      domainId: primaryId,
      userId: editor.userId,
      clientId: appId,
      name: "a",
      scopes: write,
    });
    // The editor becomes a viewer: links:write stops at once, the grant shows it.
    await env.DB.prepare("UPDATE user_domains SET role = 'viewer' WHERE user_id = ?")
      .bind(editor.userId)
      .run();
    let g = (await list(primaryId, editor.cookie)).body.grants.find((x) => x.id === g1);
    expect(g).toMatchObject({
      scopes: ["links:read", "stats:read", "links:write"],
      scopesNow: ["links:read", "stats:read"],
      roleLimits: true,
      appClosed: false,
    });
    // The owner closes the app to members: nothing works for the member.
    await env.DB.prepare("UPDATE oauth_clients SET members = 0 WHERE id = ?").bind(appId).run();
    g = (await list(primaryId, editor.cookie)).body.grants.find((x) => x.id === g1);
    expect(g).toMatchObject({ scopesNow: [], appClosed: true, app: { members: false } });
    // The owner's own grant of a closed app still works.
    const o1 = await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: appId,
      name: "o",
      scopes: write,
    });
    const og = (await list(primaryId, owner.cookie)).body.grants.find((x) => x.id === o1);
    expect(og).toMatchObject({
      scopesNow: ["links:read", "stats:read", "links:write"],
      appClosed: false,
    });
    // A disabled app: nothing works.
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = 1 WHERE id = ?").bind(appId).run();
    expect((await list(primaryId, owner.cookie)).body.grants[0]).toMatchObject({
      scopesNow: [],
      app: { disabled: true },
    });
    // A code that was never exchanged, and a grant whose refresh token ended.
    const pending = await seedGrant({
      domainId: twoId,
      userId: owner.userId,
      clientId: appId,
      name: "p",
      exchanged: false,
    });
    const old = await seedGrant({
      domainId: twoId,
      userId: owner.userId,
      clientId: appId,
      name: "q",
      now: now - 31 * DAY_MS,
    });
    const never = await seedGrant({
      domainId: twoId,
      userId: owner.userId,
      clientId: appId,
      name: "r",
      exchanged: false,
      now: now - 120_000,
    });
    const states = new Map(
      (await list(twoId, owner.cookie)).body.grants.map((x) => [x.id, x.state] as const),
    );
    expect(states.get(pending)).toBe("pending");
    expect(states.get(old)).toBe("ended");
    expect(states.get(never)).toBe("ended");
  });

  it("has no hash, code, token, or redirect address, and says when apps are off", async () => {
    const t = await seedTokenGrant({ domainId: primaryId, userId: owner.userId, clientId: appId });
    await seedGrant({ domainId: primaryId, userId: owner.userId, clientId: appId, name: "h" });
    await setSwitch(0, "oauth", false);
    for (const mine of [true, false]) {
      const { res, body } = await list(primaryId, owner.cookie, mine);
      expect(body.oauth).toBe(false);
      const text = await res.text();
      for (const part of [
        t.accessToken,
        t.refreshToken,
        "code-h",
        "ah-h",
        "at-h",
        "rh-h",
        "rt-h",
        "callback",
        "challenge",
        "clck_at_",
        "clck_rt_",
      ]) {
        expect(text, part).not.toContain(part);
      }
    }
  });

  it("reads a few rows and writes none", async () => {
    const editor = await memberSession("ed@example.com", { [primaryId]: "editor" });
    for (let i = 0; i < 5; i++) {
      await seedGrant({
        domainId: primaryId,
        userId: editor.userId,
        clientId: appId,
        name: `e${i}`,
      });
    }
    // Grants of others do not change what the user's own list reads.
    const other = await memberSession("other@example.com", { [primaryId]: "viewer" });
    for (let i = 0; i < 40; i++) {
      await seedGrant({
        domainId: primaryId,
        userId: other.userId,
        clientId: appId,
        name: `x${i}`,
      });
    }
    const { res, meter } = await metered(
      "GET",
      `/domains/${primaryId}/oauth/grants?mine=1`,
      editor.cookie,
    );
    expect(res.status).toBe(200);
    expect(meter.rowsWritten).toBe(0);
    const listRead = meter.log.find((l) => l.sql.includes("c.name AS app_name"))?.rowsRead ?? 0;
    expect(listRead).toBeGreaterThan(0);
    expect(listRead).toBeLessThanOrEqual(5 * 4 + 5);
  });
});

describe("revoke", () => {
  it("lets a user revoke the user's own grant: the audit row first, then the token stops", async () => {
    const editor = await memberSession("ed@example.com", { [primaryId]: "editor" });
    const t = await seedTokenGrant({ domainId: primaryId, userId: editor.userId, clientId: appId });
    const call = () =>
      exports.default.fetch(`${PRIMARY}/api/v1/links`, {
        headers: { Authorization: `Bearer ${t.accessToken}` },
      });
    expect((await call()).status).toBe(200);
    const { res, meter } = await metered(
      "DELETE",
      `/domains/${primaryId}/oauth/grants/${t.id}`,
      editor.cookie,
      {},
    );
    expect(res.status).toBe(204);
    // The batch: the audit row, then the delete.
    const writes = meter.log.filter((l) => l.rowsWritten > 0).map((l) => l.sql);
    expect(writes[0]).toMatch(/^INSERT INTO auth_events/);
    expect(writes[1]).toMatch(/^DELETE FROM oauth_grants/);
    expect(await revokedEvents()).toEqual([
      { user_id: editor.userId, target: "Claude on links.example.com" },
    ]);
    expect(await grantCount()).toBe(0);
    expect((await call()).status).toBe(401);
    // A second revoke finds nothing.
    expect((await revoke(primaryId, t.id, editor.cookie)).status).toBe(404);
  });

  it("lets the owner revoke a grant of any user, with the owner in the audit row", async () => {
    const viewer = await memberSession("vi@example.com", { [primaryId]: "viewer" });
    const id = await seedGrant({
      domainId: primaryId,
      userId: viewer.userId,
      clientId: appId,
      name: "v",
    });
    expect((await revoke(primaryId, id, owner.cookie)).status).toBe(204);
    expect(await revokedEvents()).toEqual([
      { user_id: owner.userId, target: "Claude on links.example.com" },
    ]);
  });

  it("gives 404 and writes nothing for a grant of another user, another domain, or none", async () => {
    const editor = await memberSession("ed@example.com", {
      [primaryId]: "editor",
      [twoId]: "editor",
    });
    const viewer = await memberSession("vi@example.com", { [primaryId]: "viewer" });
    const others = await seedGrant({
      domainId: primaryId,
      userId: viewer.userId,
      clientId: appId,
      name: "v",
    });
    const ownersOne = await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: appId,
      name: "o",
    });
    const elsewhere = await seedGrant({
      domainId: twoId,
      userId: editor.userId,
      clientId: appId,
      name: "e",
    });
    const before = await grantCount();
    for (const [domain, grant, cookie, label] of [
      [primaryId, others, editor.cookie, "an editor, the grant of a viewer"],
      [primaryId, ownersOne, editor.cookie, "an editor, the grant of the owner"],
      [primaryId, ownersOne, viewer.cookie, "a viewer, the grant of the owner"],
      [primaryId, elsewhere, editor.cookie, "the user's own grant through another domain"],
      [primaryId, elsewhere, owner.cookie, "the owner, a grant through another domain"],
      [primaryId, 999_999, owner.cookie, "no such grant"],
    ] as const) {
      const { res, meter } = await metered(
        "DELETE",
        `/domains/${domain}/oauth/grants/${grant}`,
        cookie,
        {},
      );
      expect(res.status, label).toBe(404);
      expect(meter.rowsWritten, label).toBe(0);
    }
    expect((await revoke(primaryId, 0, owner.cookie)).status).toBe(404);
    expect(await grantCount()).toBe(before);
    expect(await revokedEvents()).toEqual([]);
    // A domain without a role: 404, as for every domain route.
    const outsider = await memberSession("out@example.com", { [twoId]: "viewer" });
    expect((await revoke(primaryId, others, outsider.cookie)).status).toBe(404);
    expect(await grantCount()).toBe(before);
  });

  it("checks the Origin and the JSON body, needs a session, and takes no field", async () => {
    const id = await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: appId,
      name: "o",
    });
    expect((await revoke(primaryId, id, owner.cookie, { origin: null })).status).toBe(403);
    expect(
      (await revoke(primaryId, id, owner.cookie, { origin: "https://evil.example" })).status,
    ).toBe(403);
    // A form body, as a page of another site can send, is refused before the route.
    const form = await exports.default.fetch(
      `${PRIMARY}/admin/api/domains/${primaryId}/oauth/grants/${id}`,
      {
        method: "DELETE",
        headers: {
          Cookie: owner.cookie,
          Origin: PRIMARY,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "a=1",
      },
    );
    expect(form.status).toBe(415);
    expect(
      (
        await api(`/domains/${primaryId}/oauth/grants/${id}`, {
          method: "DELETE",
          body: { confirm: "x" },
          cookie: owner.cookie,
        })
      ).status,
    ).toBe(400);
    expect(
      (await api(`/domains/${primaryId}/oauth/grants/${id}`, { method: "DELETE", body: {} }))
        .status,
    ).toBe(401);
    expect(await grantCount()).toBe(1);
    expect(await revokedEvents()).toEqual([]);
  });

  it("needs no fresh session: a revoke only takes access away", async () => {
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 60 * 60_000);
    const cookie = old.setCookie.split(";")[0] as string;
    const id = await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: appId,
      name: "o",
    });
    expect((await revoke(primaryId, id, cookie)).status).toBe(204);
  });
});
