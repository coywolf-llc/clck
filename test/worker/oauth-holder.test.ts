import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import { APPROVE_ROWS, userGrantReads } from "../../src/db/oauth-grants";
import type { AppEnv } from "../../src/env";
import { runGated, StepRace } from "../../src/oauth/grants";
import { changeUserRoles, removeUser } from "../../src/routes/admin-api/users";
import { wrapDb } from "./helpers/clicks";
import { resetDb, seedDomain } from "./helpers/db";
import {
  authorizeQuery,
  CHALLENGE,
  oauthPost,
  redirectParams,
  seedClient,
  seedTokenGrant,
  setSwitch,
  type TokenGrant,
  VERIFIER,
} from "./helpers/oauth";
import {
  api,
  type Member,
  memberSession,
  type Owner,
  PRIMARY,
  setupOwner,
} from "./helpers/request";

/**
 * Who may hold a grant (Phase 6 review, O1, O2, and O4): a grant counts only while the role row
 * of its user is as old as the grant, a role removal ends every grant of the user on the domain
 * in its own batch, and a failed constraint that is not the budget gate is never "budget
 * reached".
 */

const TOKEN = `${PRIMARY}/api/oauth/token`;
const CALLBACK = "https://app.example/callback";
const APP_ID = "clck_app_HHHHHHHHHHHHHHHHHHHHHH";
const BUDGET = 90_000;

let owner: Owner;
let primaryId: number;
let twoId: number;
let appId: number;
let member: Member;

const send = (r: Request) => exports.default.fetch(r);
const one = async <T>(sql: string, ...values: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...values)
    .first<T>("n")) as T;
const grantsOf = (userId: number) =>
  one<number>("SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ?", userId);
const audit = () => ({ userId: owner.userId, ua: null, now: Date.now() });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const rest = (token: string) =>
  send(new Request(`${PRIMARY}/api/v1/links`, { headers: { Authorization: `Bearer ${token}` } }));
const mcp = (token: string) =>
  send(
    new Request(`${PRIMARY}/api/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
const refresh = (g: TokenGrant) =>
  send(
    oauthPost(TOKEN, {
      grant_type: "refresh_token",
      refresh_token: g.refreshToken,
      client_id: APP_ID,
    }),
  );
const setRoles = (userId: number, domains: { id: number; role: string }[]) =>
  api(`/users/${userId}`, { method: "PATCH", body: { domains }, cookie: owner.cookie });
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

/** The member approves the app on the primary domain and gets a code (not exchanged). */
async function approve(cookie: string): Promise<string> {
  const res = await api("/oauth/authorization/approve", {
    body: {
      query: authorizeQuery({
        response_type: "code",
        client_id: APP_ID,
        redirect_uri: CALLBACK,
        scope: "links:read",
        state: "st",
        resource: `${PRIMARY}/api/v1`,
        code_challenge: CHALLENGE,
        code_challenge_method: "S256",
      }),
      scopes: ["links:read"],
    },
    cookie,
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return redirectParams(((await res.json()) as { redirect_to: string }).redirect_to).code as string;
}
const exchange = (code: string) =>
  send(
    oauthPost(TOKEN, {
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      client_id: APP_ID,
    }),
  );

/** Takes the role row away and gives a new one, straight in D1: what an old removal left. */
async function roleAgain(userId: number, domainId: number, role = "editor"): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user_domains WHERE user_id = ? AND domain_id = ?").bind(
      userId,
      domainId,
    ),
    env.DB.prepare(
      "INSERT INTO user_domains (user_id, domain_id, role, created_at) VALUES (?, ?, ?, ?)",
    ).bind(userId, domainId, role, Date.now() + 5),
  ]);
}

const addRole = (userId: number, domainId: number) =>
  env.DB.prepare(
    "INSERT INTO user_domains (user_id, domain_id, role, created_at) VALUES (?, ?, 'viewer', ?)",
  )
    .bind(userId, domainId, Date.now())
    .run();

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = await one<number>("SELECT id AS n FROM domains WHERE is_primary = 1");
  twoId = await seedDomain({ hostname: "two.example.net" });
  appId = await seedClient({
    client_id: APP_ID,
    name: "Holder",
    members: 1,
    redirect_uris: [CALLBACK],
  });
  await setSwitch(0, "oauth", true);
  await setSwitch(primaryId, "mcp", true);
  member = await memberSession("m@example.com", { [primaryId]: "editor", [twoId]: "viewer" });
});

describe("a role that is given back never revives a grant (O1)", () => {
  it("refuses a grant that is older than the role row, on REST, MCP, refresh, and exchange", async () => {
    const api1 = await seedTokenGrant({
      domainId: primaryId,
      userId: member.userId,
      clientId: appId,
    });
    const mcp1 = await seedTokenGrant({
      domainId: primaryId,
      userId: member.userId,
      clientId: appId,
      resource: "mcp",
    });
    const code = await approve(member.cookie);
    expect((await rest(api1.accessToken)).status).toBe(200);
    expect((await mcp(mcp1.accessToken)).status).toBe(200);

    // The role went and came back with no step that ended the grants.
    await roleAgain(member.userId, primaryId);

    expect((await rest(api1.accessToken)).status).toBe(401);
    expect((await mcp(mcp1.accessToken)).status).toBe(401);
    for (const g of [api1, mcp1]) {
      const res = await refresh(g);
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe("invalid_grant");
    }
    const ex = await exchange(code);
    expect(ex.status).toBe(400);
    expect(await errorOf(ex)).toBe("invalid_grant");
    // Nothing was issued, and the Apps screen says that the grants give nothing now.
    expect(
      await one<number>(
        "SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ? AND code_used_at IS NULL",
        member.userId,
      ),
    ).toBe(1);
    const list = await api(`/domains/${primaryId}/oauth/grants?mine=1`, { cookie: member.cookie });
    const grants = ((await list.json()) as { grants: { scopesNow: string[] }[] }).grants;
    expect(grants).toHaveLength(3);
    expect(grants.every((g) => g.scopesNow.length === 0)).toBe(true);

    // A new approval works: its grant is as new as the role.
    await wait(10);
    const fresh = await exchange(await approve(member.cookie));
    expect(fresh.status).toBe(200);
    const token = ((await fresh.json()) as { access_token: string }).access_token;
    expect((await rest(token)).status).toBe(200);
  });

  it("ends the grants that an unfinished removal left, before a role comes back (the reviewer's scenario)", async () => {
    // Six domains with 20 grants each; the member had a role on each.
    const domains = [primaryId, twoId];
    for (let i = 0; i < 4; i++) domains.push(await seedDomain({ hostname: `d${i}.example.org` }));
    const last = domains[domains.length - 1] as number;
    const tokens: TokenGrant[] = [];
    for (const d of domains) {
      for (let i = 0; i < 20; i++) {
        const g = await seedTokenGrant({ domainId: d, userId: member.userId, clientId: appId });
        if (d === last) tokens.push(g);
      }
    }
    // What the code before the fix left after `PATCH {domains: []}` and no second request:
    // no role row, and the grants of the last domain.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM user_domains WHERE user_id = ?").bind(member.userId),
      env.DB.prepare("DELETE FROM oauth_grants WHERE user_id = ? AND domain_id <> ?").bind(
        member.userId,
        last,
      ),
    ]);
    expect(await grantsOf(member.userId)).toBe(20);

    // Later the owner gives the editor role on that domain back.
    const res = await setRoles(member.userId, [{ id: last, role: "editor" }]);
    expect(res.status).toBe(200);
    expect(await grantsOf(member.userId)).toBe(0);
    expect(
      await one<string>("SELECT target AS n FROM auth_events WHERE type = 'oauth_grants_ended'"),
    ).toBe("m@example.com on d3.example.org");
    const again = await refresh(tokens[0] as TokenGrant);
    expect(again.status).toBe(400);
    expect(await errorOf(again)).toBe("invalid_grant");
  });

  it("keeps a grant through editor, viewer, and editor again, with the scopes of the role", async () => {
    const g = await seedTokenGrant({ domainId: primaryId, userId: member.userId, clientId: appId });
    const made = () =>
      one<number>(
        "SELECT created_at AS n FROM user_domains WHERE user_id = ? AND domain_id = ?",
        member.userId,
        primaryId,
      );
    const before = await made();
    const write = () =>
      send(
        new Request(`${PRIMARY}/api/v1/links`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${g.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ destination: "https://example.org/a" }),
        }),
      );
    expect((await write()).status).toBe(201);
    await wait(5);
    expect((await setRoles(member.userId, [{ id: primaryId, role: "viewer" }])).status).toBe(200);
    // The same grant, clamped to the viewer's scopes.
    expect(await grantsOf(member.userId)).toBe(1);
    expect((await write()).status).toBe(403);
    expect((await rest(g.accessToken)).status).toBe(200);
    await wait(5);
    expect((await setRoles(member.userId, [{ id: primaryId, role: "editor" }])).status).toBe(200);
    expect((await write()).status).toBe(201);
    expect((await refresh(g)).status).toBe(200);
    // The kept row keeps its time, so the grant stays covered.
    expect(await made()).toBe(before);
  });
});

describe("a role removal ends every grant of the user on the domain (O2)", () => {
  it("ends a grant that was approved between the route's read and its batch", async () => {
    await seedTokenGrant({ domainId: primaryId, userId: member.userId, clientId: appId });
    // The route's read.
    const read = await userGrantReads(env.DB, member.userId);
    // The member approves one more now, and a grant on a domain that had none at the read.
    const code = await approve(member.cookie);
    const late = await seedTokenGrant({ domainId: twoId, userId: member.userId, clientId: appId });
    expect(await grantsOf(member.userId)).toBe(3);
    // The route's batch, with the read of before.
    const day = Math.floor(Date.now() / 86_400_000);
    const left = await changeUserRoles(
      env.DB,
      { id: member.userId, email: "m@example.com" },
      [],
      read,
      { d1WriteBudget: BUDGET },
      audit(),
    );
    expect(left).toBe(0);
    expect(await grantsOf(member.userId)).toBe(0);
    // Counted from D1: three grants, 8 rows each, and the rows of the approval (review C2).
    expect(await one<number>("SELECT api_rows AS n FROM write_usage WHERE day = ?", day)).toBe(
      24 + APPROVE_ROWS,
    );
    expect(
      await one<number>("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'oauth_grants_ended'"),
    ).toBe(2);
    expect((await exchange(code)).status).toBe(400);
    expect((await rest(late.accessToken)).status).toBe(401);
    // The role comes back: nothing of before works.
    expect((await setRoles(member.userId, [{ id: primaryId, role: "editor" }])).status).toBe(200);
    expect((await exchange(code)).status).toBe(400);
  });

  it("says what is left for a grant on a domain that the batch did not name, and the next request ends it", async () => {
    // The read of the route: no role on a third domain, and no grant.
    const third = await seedDomain({ hostname: "three.example.org" });
    const read = await userGrantReads(env.DB, member.userId);
    // Another request of the owner gives a role there, and the member approves.
    await addRole(member.userId, third);
    await seedTokenGrant({ domainId: third, userId: member.userId, clientId: appId });
    const left = await changeUserRoles(
      env.DB,
      { id: member.userId, email: "m@example.com" },
      [],
      read,
      { d1WriteBudget: BUDGET },
      audit(),
    );
    // Never "done" while a grant has no role: the answer is `202` with this number.
    expect(left).toBe(1);
    const res = await setRoles(member.userId, []);
    expect(res.status).toBe(200);
    expect(await grantsOf(member.userId)).toBe(0);
  });

  it("gives no tokens for a code whose user lost the role, and writes nothing", async () => {
    const code = await approve(member.cookie);
    await env.DB.prepare("DELETE FROM user_domains WHERE user_id = ?").bind(member.userId).run();
    const rows = async () =>
      JSON.stringify((await env.DB.prepare("SELECT * FROM oauth_grants").all()).results);
    const before = await rows();
    const ex = await exchange(code);
    expect(ex.status).toBe(400);
    expect(await errorOf(ex)).toBe("invalid_grant");
    expect(await rows()).toBe(before);
  });

  it("removes a role with no grant at the budget: no rows, so no gate", async () => {
    const day = Math.floor(Date.now() / 86_400_000);
    await env.DB.prepare("INSERT INTO write_usage (day, api_rows) VALUES (?, ?)")
      .bind(day, BUDGET)
      .run();
    expect((await setRoles(member.userId, [])).status).toBe(200);
    expect(
      await one<number>("SELECT COUNT(*) AS n FROM user_domains WHERE user_id = ?", member.userId),
    ).toBe(0);
  });
});

describe("a failed constraint that is not the budget gate (O4)", () => {
  it("is 429 only for the gate's own constraint", async () => {
    const day = Math.floor(Date.now() / 86_400_000);
    const gate = env.DB.prepare("INSERT INTO write_usage (day, clicks_stopped) VALUES (?, 2)").bind(
      day,
    );
    await expect(runGated(env.DB, [gate], Date.now())).rejects.toMatchObject({
      status: 429,
      code: "budget_reached",
    });
    // A foreign key: a grant of a user that does not exist.
    const foreign = env.DB.prepare(
      `INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
         created_at, expires_at) VALUES (?, 999999, ?, 'api', 'links:read', 'x', 1, 2)`,
    ).bind(primaryId, appId);
    const failed = await runGated(env.DB, [foreign], Date.now()).catch((e) => e);
    expect(failed).toBeInstanceOf(StepRace);
    expect(failed).toMatchObject({ status: 409, code: "changed" });
    expect(failed.headers).toBeUndefined();
    expect(failed.message).not.toMatch(/budget/i);
  });

  it("answers with the grants that are left when one arrives during the removal of a user", async () => {
    const third = await seedDomain({ hostname: "three.example.org" });
    const read = await userGrantReads(env.DB, member.userId);
    await addRole(member.userId, third);
    await seedTokenGrant({ domainId: third, userId: member.userId, clientId: appId });
    const user = { id: member.userId, email: "m@example.com" };
    const result = await removeUser(env.DB, user, read, { d1WriteBudget: BUDGET }, audit());
    // The route answers `202` with this number, never the budget text.
    expect(result).toEqual({ left: 1 });
    // Rolled back: the user and the audit log are as before.
    expect(await one<number>("SELECT COUNT(*) AS n FROM users WHERE id = ?", member.userId)).toBe(
      1,
    );
    expect(
      await one<number>("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'user_removed'"),
    ).toBe(0);
    const res = await api(`/users/${member.userId}`, {
      method: "DELETE",
      body: { confirm: "m@example.com" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(204);
    expect(await one<number>("SELECT COUNT(*) AS n FROM users WHERE id = ?", member.userId)).toBe(
      0,
    );
  });

  it("answers 202, not has_links, when a grant arrives during the removal of a domain", async () => {
    const gone = await seedDomain({ hostname: "gone.example.org" });
    await addRole(member.userId, gone);
    // A grant is approved after the route counted the grants of the domain, before its batch.
    let raced = false;
    const db = wrapDb(env.DB, {
      beforeBatch: async (sql) => {
        if (raced || !sql.some((s) => /DELETE FROM domains/.test(s))) return;
        raced = true;
        await seedTokenGrant({ domainId: gone, userId: member.userId, clientId: appId });
      },
    });
    const remove = (o: Partial<AppEnv> = {}) =>
      handleRequest(
        new Request(`${PRIMARY}/admin/api/domains/${gone}`, {
          method: "DELETE",
          headers: {
            Origin: PRIMARY,
            "Content-Type": "application/json",
            Cookie: owner.cookie,
          },
          body: JSON.stringify({ confirm: "gone.example.org" }),
        }),
        { ...env, ...o } as AppEnv,
        createExecutionContext(),
      );
    const first = await remove({ DB: db });
    expect(raced).toBe(true);
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ done: false, grantsLeft: 1 });
    expect(first.headers.get("Retry-After")).toBeNull();
    expect(await one<number>("SELECT COUNT(*) AS n FROM domains WHERE id = ?", gone)).toBe(1);
    // The same request goes on.
    expect((await remove()).status).toBe(204);
    expect(await one<number>("SELECT COUNT(*) AS n FROM domains WHERE id = ?", gone)).toBe(0);
  });
});
