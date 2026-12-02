import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import { createApiToken } from "../../src/auth/api-tokens";
import { healthListStatement } from "../../src/db/links";
import type { AppEnv } from "../../src/env";
import { clearRefusalCache } from "../../src/oauth/bearer";
import { yourlsApi } from "../../src/routes/yourls";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { countingDb } from "./helpers/groups";
import {
  awayFromMinuteEnd,
  oauthSnapshot,
  seedClient,
  seedTokenGrant,
  setSwitch,
  type TokenGrant,
} from "./helpers/oauth";
import { readMeter } from "./helpers/reports";
import {
  api,
  type Member,
  memberSession,
  type Owner,
  PRIMARY,
  setupOwner,
} from "./helpers/request";

/**
 * OAuth access tokens on the REST API (docs/plan-phase-6.md, Task 8, "Tokens everywhere"): one
 * domain and one resource for each token, the scopes of the grant that the role allows now,
 * `members`, the answers of each refusal, `app_hold`, and API tokens exactly as before.
 */

const OTHER = "https://two.example.net";
const METADATA = `${PRIMARY}/.well-known/oauth-protected-resource/api/v1`;

let owner: Owner;
let primaryId: number;
let twoId: number;
let appId: number;
let ownerGrant: TokenGrant;
let apiToken: string;

function rest(
  path: string,
  token: string,
  o: { method?: string; body?: unknown; host?: string } = {},
): Promise<Response> {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (o.body !== undefined) headers["Content-Type"] = "application/json";
  return exports.default.fetch(`${o.host ?? PRIMARY}/api/v1${path}`, {
    method,
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
}

/** A request through the router with a metered database; waits for `waitUntil()`. */
async function metered(path: string, token: string, o: { method?: string; body?: unknown } = {}) {
  const meter = readMeter();
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (o.body !== undefined) headers["Content-Type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(`${PRIMARY}/api/v1${path}`, {
      method,
      headers,
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    }),
    { ...env, DB: meter.db } as AppEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { res, meter };
}

async function expectStatus(res: Response, status: number, code?: string, label = code) {
  const text = await res.text();
  expect(res.status, `${label}: ${text}`).toBe(status);
  if (code) expect(JSON.parse(text).error.code, label).toBe(code);
}

const link = (id: number) =>
  env.DB.prepare("SELECT created_by, source, app_hold, destination FROM links WHERE id = ?")
    .bind(id)
    .first<{
      created_by: number | null;
      source: string;
      app_hold: number | null;
      destination: string;
    }>();

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  twoId = await seedDomain({ hostname: "two.example.net" });
  appId = await seedClient({ name: "Zapier", members: 1 });
  await setSwitch(0, "oauth", true);
  ownerGrant = await seedTokenGrant({ domainId: primaryId, userId: owner.userId, clientId: appId });
  apiToken = (
    await createApiToken(env.DB, primaryId, {
      name: "t",
      scopes: ["links:read", "links:write", "stats:read"],
      expiresAt: null,
      createdBy: null,
    })
  ).token;
});

describe("the domain and the resource of a token (spec section 17)", () => {
  it("gives a token for one domain 403 on another domain, for a read and a write", async () => {
    const id = await seedLink(twoId, "x", "https://example.com/x");
    for (const [path, o] of [
      ["/links", {}],
      [`/links/${id}`, {}],
      ["/stats", {}],
      ["/links", { body: { destination: "https://example.com/new" } }],
      [`/links/${id}`, { method: "PATCH", body: { title: "t" } }],
      [`/links/${id}`, { method: "DELETE" }],
    ] as const) {
      const res = await rest(path, ownerGrant.accessToken, { ...o, host: OTHER });
      await expectStatus(res, 403, "wrong_domain", `${o.method ?? "GET"} ${path}`);
    }
    // The same for an API token, as before.
    await expectStatus(await rest("/links", apiToken, { host: OTHER }), 403, "wrong_domain");
    expect(await link(id)).toMatchObject({ destination: "https://example.com/x" });
  });

  it("gives a token for the MCP resource 403 on the REST API", async () => {
    await setSwitch(primaryId, "mcp", true);
    const mcp = await seedTokenGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: appId,
      resource: "mcp",
    });
    await expectStatus(await rest("/links", mcp.accessToken), 403, "wrong_resource");
  });

  it("reads and writes with a token of this domain, and the link is the grant user's, held", async () => {
    expect((await rest("/links", ownerGrant.accessToken)).status).toBe(200);
    expect((await rest("/stats", ownerGrant.accessToken)).status).toBe(200);
    const made = await rest("/links", ownerGrant.accessToken, {
      body: { destination: "https://example.com/app", slug: "app" },
    });
    expect(made.status).toBe(201);
    const { links } = (await made.json()) as { links: { id: number }[] };
    expect(await link(links[0]?.id as number)).toMatchObject({
      created_by: owner.userId,
      source: "api",
      app_hold: 1,
    });
  });
});

describe("the answers of a refused call", () => {
  it("answers 401 with resource_metadata while oauth is on, and without it while off", async () => {
    for (const token of ["clck_at_unknown", `clck_at_${"A".repeat(62)}`, ownerGrant.refreshToken]) {
      const res = await rest("/links", token);
      expect(res.status, token).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toBe(
        `Bearer realm="clck", resource_metadata="${METADATA}", error="invalid_token"`,
      );
    }
    // No token, and an API token that is not known: as before, with resource_metadata.
    const none = await exports.default.fetch(`${PRIMARY}/api/v1/links`);
    expect(none.status).toBe(401);
    expect(none.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="clck", resource_metadata="${METADATA}"`,
    );
    await setSwitch(0, "oauth", false);
    const off = await rest("/links", ownerGrant.accessToken);
    expect(off.status).toBe(401);
    expect(off.headers.get("WWW-Authenticate")).toBe('Bearer realm="clck", error="invalid_token"');
    const plain = await exports.default.fetch(`${PRIMARY}/api/v1/links`);
    expect(plain.headers.get("WWW-Authenticate")).toBe('Bearer realm="clck"');
    // An API token works while oauth is off.
    expect((await rest("/links", apiToken)).status).toBe(200);
  });

  it("answers 401 for a disabled app, an expired token, and an ended grant", async () => {
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = 1 WHERE id = ?").bind(appId).run();
    await expectStatus(
      await rest("/links", ownerGrant.accessToken),
      401,
      "unauthorized",
      "disabled",
    );
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = NULL").run();
    expect((await rest("/links", ownerGrant.accessToken)).status).toBe(200);
    await env.DB.prepare("UPDATE oauth_grants SET access_expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    await expectStatus(
      await rest("/links", ownerGrant.accessToken),
      401,
      "unauthorized",
      "expired",
    );
    await env.DB.prepare("UPDATE oauth_grants SET access_expires_at = ?, expires_at = ?")
      .bind(Date.now() + 9e5, Date.now() - 1)
      .run();
    await expectStatus(await rest("/links", ownerGrant.accessToken), 401, "unauthorized", "ended");
  });

  it("answers 403 missing_scope with insufficient_scope for a scope that the grant lacks", async () => {
    const read = await seedTokenGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: appId,
      scopes: "links:read",
    });
    expect((await rest("/links", read.accessToken)).status).toBe(200);
    for (const [path, o, scope] of [
      ["/stats", {}, "stats:read"],
      ["/links", { body: { destination: "https://example.com/" } }, "links:write"],
      ["/links/1", { method: "DELETE" }, "links:write"],
    ] as const) {
      const res = await rest(path, read.accessToken, o);
      expect(res.status, path).toBe(403);
      expect(res.headers.get("WWW-Authenticate"), path).toBe(
        `Bearer resource_metadata="${METADATA}", error="insufficient_scope", scope="${scope}"`,
      );
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("missing_scope");
    }
  });

  it("writes no row for any refused call", async () => {
    await awayFromMinuteEnd();
    // A token of each refused kind, each against the same call.
    const viewer = await memberSession("viewer@example.com", { [primaryId]: "viewer" });
    const cases: [string, string, Record<string, unknown>][] = [];
    const add = async (
      label: string,
      over: Partial<Parameters<typeof seedTokenGrant>[0]>,
      setup?: (g: TokenGrant) => Promise<void>,
      body: Record<string, unknown> = { destination: "https://example.com/z" },
    ) => {
      const g = await seedTokenGrant({
        domainId: primaryId,
        userId: owner.userId,
        clientId: appId,
        ...over,
      });
      await setup?.(g);
      cases.push([label, g.accessToken, body]);
    };
    const set = (sql: string, ...v: unknown[]) =>
      env.DB.prepare(sql)
        .bind(...v)
        .run();
    cases.push(["unknown token", `clck_at_${"B".repeat(62)}`, {}]);
    await add("expired", {}, async (g) => {
      await set("UPDATE oauth_grants SET access_expires_at = 1 WHERE id = ?", g.id);
    });
    await add("other domain", { domainId: twoId });
    await add("other resource", { resource: "mcp" });
    const closed = await seedClient({ name: "Closed", members: 0, disabled_at: 1 });
    await add("app disabled", { clientId: closed });
    await add("no role", { userId: (await memberSession("x@example.com", {})).userId });
    const membersOff = await seedClient({ name: "Owner only", members: 0 });
    await add("members off", { userId: viewer.userId, clientId: membersOff, scopes: "links:read" });
    await add("missing scope", { scopes: "links:read" });
    await add("role too low", { userId: viewer.userId });
    const day = Math.floor(Date.now() / 86_400_000);
    const minute = Date.now() - (Date.now() % 60_000);
    // The limits: each on a user of its own, so the usage rows do not mix.
    const limited = async (label: string, sql: string, ...v: unknown[]) => {
      const u = await memberSession(`${label.replaceAll(" ", "-")}@example.com`, {
        [primaryId]: "editor",
      });
      await add(label, { userId: u.userId }, async () => {
        await set(sql, ...v, u.userId);
      });
    };
    await limited(
      "minute limit",
      "UPDATE oauth_usage SET minute_start = ?, minute_calls = 30 WHERE user_id = ?",
      minute,
    );
    await limited(
      "day limit",
      "UPDATE oauth_usage SET usage_day = ?, day_units = 300 WHERE user_id = ?",
      day,
    );
    for (const [label, token, body] of cases) {
      const before = await oauthSnapshot();
      const { res, meter } = await metered("/links", token, { body });
      expect(res.status, label).toBeGreaterThanOrEqual(401);
      expect(meter.rowsWritten, label).toBe(0);
      expect(await oauthSnapshot(), label).toBe(before);
    }
    // The install limit and the budget, for the owner's own token.
    await set(
      "INSERT INTO write_usage (day, oauth_units) VALUES (?, 1000) ON CONFLICT (day) DO UPDATE SET oauth_units = 1000",
      day,
    );
    let before = await oauthSnapshot();
    let call = await metered("/links", ownerGrant.accessToken);
    await expectStatus(call.res, 429, "install_limit");
    expect(call.meter.rowsWritten).toBe(0);
    expect(await oauthSnapshot()).toBe(before);
    await set("UPDATE write_usage SET oauth_units = 0, api_rows = 89999 WHERE day = ?", day);
    // The isolate remembers the refusal of before; the test changed the rows behind it.
    clearRefusalCache();
    before = await oauthSnapshot();
    call = await metered("/links", ownerGrant.accessToken);
    await expectStatus(call.res, 429, "budget_reached");
    expect(Number(call.res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(call.meter.rowsWritten).toBe(0);
    expect(await oauthSnapshot()).toBe(before);
    // oauth off.
    await set("UPDATE write_usage SET api_rows = 0 WHERE day = ?", day);
    clearRefusalCache();
    await setSwitch(0, "oauth", false);
    before = await oauthSnapshot();
    call = await metered("/links", ownerGrant.accessToken);
    expect(call.res.status).toBe(401);
    expect(call.meter.rowsWritten).toBe(0);
    expect(await oauthSnapshot()).toBe(before);
  }, 60_000);
});

describe("roles and members (Q161, Q164)", () => {
  let editor: Member;
  let editorGrant: TokenGrant;

  beforeEach(async () => {
    editor = await memberSession("editor@example.com", {
      [primaryId]: "editor",
      [twoId]: "viewer",
    });
    editorGrant = await seedTokenGrant({
      domainId: primaryId,
      userId: editor.userId,
      clientId: appId,
    });
  });

  const roles = (domains: { id: number; role: string }[]) =>
    api(`/users/${editor.userId}`, { method: "PATCH", body: { domains }, cookie: owner.cookie });

  it("narrows a grant when the role goes down, with no write to the grant, and widens it back", async () => {
    const write = () =>
      rest("/links", editorGrant.accessToken, { body: { destination: "https://example.com/e" } });
    expect((await write()).status).toBe(201);
    const grantRow = async () =>
      JSON.stringify(
        await env.DB.prepare("SELECT * FROM oauth_grants WHERE id = ?")
          .bind(editorGrant.id)
          .first(),
      );
    const before = await grantRow();
    expect(
      (
        await roles([
          { id: primaryId, role: "viewer" },
          { id: twoId, role: "viewer" },
        ])
      ).status,
    ).toBe(200);
    expect(await grantRow()).toBe(before);
    const refused = await write();
    expect(refused.status).toBe(403);
    expect(refused.headers.get("WWW-Authenticate")).toBeNull();
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    expect((await rest("/links", editorGrant.accessToken)).status).toBe(200);
    expect(
      (
        await roles([
          { id: primaryId, role: "editor" },
          { id: twoId, role: "viewer" },
        ])
      ).status,
    ).toBe(200);
    expect((await write()).status).toBe(201);
  });

  it("ends the grants of a removed role in the batch of the change, counted, and the token gets 401", async () => {
    const day = Math.floor(Date.now() / 86_400_000);
    const rows = async () =>
      (await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
        .bind(day)
        .first<number>("api_rows")) ?? 0;
    const before = await rows();
    expect((await roles([{ id: twoId, role: "viewer" }])).status).toBe(200);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ?")
        .bind(editor.userId)
        .first("n"),
    ).toBe(0);
    expect((await rows()) - before).toBe(8);
    expect(
      await env.DB.prepare(
        "SELECT target FROM auth_events WHERE type = 'oauth_grants_ended'",
      ).first("target"),
    ).toBe("editor@example.com on links.example.com");
    await expectStatus(await rest("/links", editorGrant.accessToken), 401, "unauthorized");
  });

  it("answers 429 and changes nothing when the rows of a removed role do not fit", async () => {
    const day = Math.floor(Date.now() / 86_400_000);
    await env.DB.prepare("INSERT INTO write_usage (day, api_rows) VALUES (?, 89995)")
      .bind(day)
      .run();
    const res = await roles([{ id: twoId, role: "viewer" }]);
    expect(res.status).toBe(429);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ?")
        .bind(editor.userId)
        .first("n"),
    ).toBe(1);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM user_domains WHERE user_id = ?")
        .bind(editor.userId)
        .first("n"),
    ).toBe(2);
  });

  it("removes a user with every grant in one counted batch", async () => {
    // 150 grants of the user on many domains (each domain holds at most 20).
    const domains: number[] = [primaryId, twoId];
    for (let i = 0; i < 6; i++) domains.push(await seedDomain({ hostname: `d${i}.example.org` }));
    await env.DB.batch(
      domains.map((d) =>
        env.DB.prepare(
          "INSERT INTO user_domains (user_id, domain_id, role, created_at) VALUES (?, ?, 'viewer', 1) ON CONFLICT DO NOTHING",
        ).bind(editor.userId, d),
      ),
    );
    let made = 1;
    for (const d of domains) {
      for (let i = d === primaryId ? 1 : 0; i < 19 && made < 150; i++, made++) {
        await seedTokenGrant({
          domainId: d,
          userId: editor.userId,
          clientId: appId,
          scopes: "links:read",
        });
      }
    }
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ?")
        .bind(editor.userId)
        .first("n"),
    ).toBe(150);
    const day = Math.floor(Date.now() / 86_400_000);
    const res = await api(`/users/${editor.userId}`, {
      method: "DELETE",
      body: { confirm: "editor@example.com" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(204);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?")
        .bind(editor.userId)
        .first("n"),
    ).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants").first("n")).toBe(1);
    // The rows of the grants that ended, counted from D1, and one audit row for each domain.
    expect(
      await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
        .bind(day)
        .first("api_rows"),
    ).toBe(150 * 8);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM auth_events WHERE type = 'oauth_grants_ended'",
      ).first("n"),
    ).toBe(8);
    expect((await api("/me", { cookie: editor.cookie })).status).toBe(401);
    await expectStatus(await rest("/links", editorGrant.accessToken), 401, "unauthorized");
  });

  it("answers 429 and changes nothing when the rows of a removed user do not fit", async () => {
    const day = Math.floor(Date.now() / 86_400_000);
    // Room for a call that reads (6 rows), not for the 160 rows of the grants of a user.
    await env.DB.prepare("INSERT INTO write_usage (day, api_rows) VALUES (?, 89990)")
      .bind(day)
      .run();
    const res = await api(`/users/${editor.userId}`, {
      method: "DELETE",
      body: { confirm: "editor@example.com" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(429);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?")
        .bind(editor.userId)
        .first("n"),
    ).toBe(1);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?")
        .bind(editor.userId)
        .first("n"),
    ).toBe(1);
    expect((await rest("/links", editorGrant.accessToken)).status).toBe(200);
  });

  it("stops a member's token while the app is closed to members; the owner's works all the time", async () => {
    const off = (on: boolean) =>
      env.DB.prepare("UPDATE oauth_clients SET members = ? WHERE id = ?")
        .bind(on ? 1 : 0, appId)
        .run();
    expect((await rest("/links", editorGrant.accessToken)).status).toBe(200);
    await off(false);
    await expectStatus(await rest("/links", editorGrant.accessToken), 401, "unauthorized");
    expect((await rest("/links", ownerGrant.accessToken)).status).toBe(200);
    await off(true);
    expect((await rest("/links", editorGrant.accessToken)).status).toBe(200);
  });
});

describe("the removal of a domain with grants", () => {
  it("ends the grants first: 202, then the domain is gone", async () => {
    const d = await seedDomain({ hostname: "gone.example.org" });
    const members: number[] = [];
    for (let i = 0; i < 8; i++) {
      members.push((await memberSession(`m${i}@example.com`, { [d]: "viewer" })).userId);
    }
    for (let i = 0; i < 150; i++) {
      await seedTokenGrant({
        domainId: d,
        userId: members[i % 8] as number,
        clientId: appId,
        scopes: "links:read",
      });
    }
    const remove = () =>
      api(`/domains/${d}`, {
        method: "DELETE",
        body: { confirm: "gone.example.org" },
        cookie: owner.cookie,
      });
    const day = Math.floor(Date.now() / 86_400_000);
    const first = await remove();
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ done: false, grantsLeft: 50 });
    expect(
      await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
        .bind(day)
        .first("api_rows"),
    ).toBe(800);
    expect((await remove()).status).toBe(204);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM domains WHERE id = ?").bind(d).first("n"),
    ).toBe(0);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_usage WHERE domain_id = ?")
        .bind(d)
        .first("n"),
    ).toBe(0);
  });

  it("answers 429 and changes nothing when the rows do not fit, and never ends the grants of a domain with links", async () => {
    const d = await seedDomain({ hostname: "keep.example.org" });
    const m = await memberSession("k@example.com", { [d]: "viewer" });
    await seedTokenGrant({ domainId: d, userId: m.userId, clientId: appId, scopes: "links:read" });
    const day = Math.floor(Date.now() / 86_400_000);
    await env.DB.prepare("INSERT INTO write_usage (day, api_rows) VALUES (?, 89995)")
      .bind(day)
      .run();
    const remove = () =>
      api(`/domains/${d}`, {
        method: "DELETE",
        body: { confirm: "keep.example.org" },
        cookie: owner.cookie,
      });
    expect((await remove()).status).toBe(429);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE domain_id = ?")
        .bind(d)
        .first("n"),
    ).toBe(1);
    await env.DB.prepare("UPDATE write_usage SET api_rows = 0").run();
    await seedLink(d, "l", "https://example.com/");
    expect((await remove()).status).toBe(409);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE domain_id = ?")
        .bind(d)
        .first("n"),
    ).toBe(1);
  });
});

describe("app_hold (Q182)", () => {
  it("holds a link that an app made or moved, and only a person clears it", async () => {
    // Made with an OAuth token: held. Made with an API token or in the admin: not held.
    const app = await rest("/links", ownerGrant.accessToken, {
      body: { destination: "https://example.com/a", slug: "by-app", channels: [] },
    });
    const appLink = ((await app.json()) as { links: { id: number }[] }).links[0]?.id as number;
    const viaApi = await rest("/links", apiToken, {
      body: { destination: "https://example.com/b", slug: "by-token" },
    });
    const tokenLink = ((await viaApi.json()) as { links: { id: number }[] }).links[0]?.id as number;
    const admin = await api(`/domains/${primaryId}/links`, {
      body: { destination: "https://example.com/c", slug: "by-person" },
      cookie: owner.cookie,
    });
    const personLink = ((await admin.json()) as { links: { id: number }[] }).links[0]?.id as number;
    expect((await link(appLink))?.app_hold).toBe(1);
    expect((await link(tokenLink))?.app_hold).toBeNull();
    expect((await link(personLink))?.app_hold).toBeNull();
    // An app that changes the destination of a link holds it; a title change keeps the hold.
    expect(
      (
        await rest(`/links/${personLink}`, ownerGrant.accessToken, {
          method: "PATCH",
          body: { destination: "https://example.com/moved" },
        })
      ).status,
    ).toBe(200);
    expect((await link(personLink))?.app_hold).toBe(1);
    expect(
      (
        await rest(`/links/${personLink}`, ownerGrant.accessToken, {
          method: "PATCH",
          body: { title: "x" },
        })
      ).status,
    ).toBe(200);
    expect((await link(personLink))?.app_hold).toBe(1);
    // An API token's PATCH does not clear it either.
    await rest(`/links/${personLink}`, apiToken, { method: "PATCH", body: { title: "y" } });
    expect((await link(personLink))?.app_hold).toBe(1);
    // The admin shows it.
    const shown = (await (
      await api(`/domains/${primaryId}/links/${personLink}`, { cookie: owner.cookie })
    ).json()) as {
      link: { app_hold: boolean };
    };
    expect(shown.link.app_hold).toBe(true);
    // A save of a person in the admin clears it.
    const saved = await api(`/domains/${primaryId}/links/${personLink}`, {
      method: "PATCH",
      body: { title: "saved" },
      cookie: owner.cookie,
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { link: { app_hold: boolean } }).link.app_hold).toBe(false);
    expect((await link(personLink))?.app_hold).toBeNull();
    // "Check on the next run" clears it too.
    expect(
      (
        await api(`/domains/${primaryId}/links/${appLink}/check`, {
          body: { destination: "https://example.com/a" },
          cookie: owner.cookie,
        })
      ).status,
    ).toBe(200);
    expect((await link(appLink))?.app_hold).toBeNull();
  });

  it("holds every link of a group whose destination an app moved, and the channel links that it made", async () => {
    await env.DB.prepare(
      "INSERT INTO channels (domain_id, key, name, source, medium, suffix, position, created_at) VALUES (?, 'x', 'X', 'x', 'social', 'x', 1, 1)",
    )
      .bind(primaryId)
      .run();
    const made = await rest("/links", ownerGrant.accessToken, {
      body: { destination: "https://example.com/g", slug: "grp", channels: ["x"] },
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const holds = async () =>
      (
        await env.DB.prepare("SELECT slug, app_hold FROM links WHERE domain_id = ? ORDER BY id")
          .bind(primaryId)
          .all()
      ).results;
    expect(await holds()).toEqual([
      { slug: "grp", app_hold: 1 },
      { slug: "grp-x", app_hold: 1 },
    ]);
    // A person saves the main link with a new destination: the group moves, and the holds go.
    const main = (await env.DB.prepare("SELECT id FROM links WHERE slug = 'grp'").first<number>(
      "id",
    )) as number;
    expect(
      (
        await api(`/domains/${primaryId}/links/${main}`, {
          method: "PATCH",
          body: { destination: "https://example.com/p" },
          cookie: owner.cookie,
        })
      ).status,
    ).toBe(200);
    expect(await holds()).toEqual([
      { slug: "grp", app_hold: null },
      { slug: "grp-x", app_hold: null },
    ]);
    // The app moves the group again: every link of it is held.
    expect(
      (
        await rest(`/links/${main}`, ownerGrant.accessToken, {
          method: "PATCH",
          body: { destination: "https://example.com/q" },
        })
      ).status,
    ).toBe(200);
    expect(await holds()).toEqual([
      { slug: "grp", app_hold: 1 },
      { slug: "grp-x", app_hold: 1 },
    ]);
  });

  it("is never picked by the health step, also when it is the oldest", async () => {
    const held = await seedLink(primaryId, "held", "https://held.example.com/secret");
    await env.DB.prepare("UPDATE links SET app_hold = 1, created_at = 1 WHERE id = ?")
      .bind(held)
      .run();
    const free = await seedLink(primaryId, "free", "https://free.example.com/");
    const picked = (
      await healthListStatement(env.DB, Date.now(), 40).all<{ id: number }>()
    ).results.map((r) => r.id);
    expect(picked).toEqual([free]);
  });
});

describe("API tokens and the YOURLS API", () => {
  it("keeps an API token as before: no read of an OAuth table, no limit, no write", async () => {
    const { res, meter } = await metered("/links", apiToken);
    expect(res.status).toBe(200);
    expect(meter.log.some((l) => /oauth_|write_usage|settings/.test(l.sql))).toBe(false);
    // Many calls in a row: no limit.
    for (let i = 0; i < 40; i++) expect((await rest("/links", apiToken)).status).toBe(200);
  });

  it("gives an OAuth token the YOURLS sign-in error with no D1 call", async () => {
    for (const signature of [
      ownerGrant.accessToken,
      ownerGrant.refreshToken,
      "clck_ac_x",
      "clck_cs_y",
    ]) {
      const counting = countingDb();
      const q = new URLSearchParams({
        action: "url-stats",
        signature,
        format: "json",
        shorturl: "x",
      });
      const res = await yourlsApi(
        new Request(`${PRIMARY}/yourls-api.php?${q}`),
        { ...env, DB: counting.db } as AppEnv,
        createExecutionContext(),
        { id: primaryId, hostname: "links.example.com" } as never,
      );
      expect(res.status, signature).toBe(403);
      expect(await res.json()).toMatchObject({ message: "Invalid username or password" });
      expect(counting.calls(), signature).toBe(0);
    }
    // An API token still works there.
    const q = new URLSearchParams({ action: "db-stats", signature: apiToken, format: "json" });
    expect((await exports.default.fetch(`${PRIMARY}/yourls-api.php?${q}`)).status).toBe(200);
  });
});
