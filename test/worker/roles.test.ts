import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { adminApi } from "../../src/routes/admin-api/app";
import { groupErrors, resetDb, seedDomain, seedLink, sortClicksErrors } from "./helpers/db";
import { api, type Member, memberSession, type Owner, setupOwner } from "./helpers/request";

/**
 * Roles for each domain (docs/plan-phase-2.md, Task 9, Q44). The owner has every domain. Any
 * other user has only the domains of its `user_domains` rows: no row is a 404, as for a
 * domain that does not exist, and a viewer gets 403 on every route that changes data.
 */

let owner: Owner;
let a: number;
let b: number;
let c: number;
let linkA: number;
let linkB: number;
let linkC: number;

const MUTATING = new Set(["POST", "PATCH", "PUT", "DELETE"]);

/** Every route of the admin API under `/domains/:domainId`, from the router itself. */
function domainRoutes(): { method: string; path: string }[] {
  const seen = new Set<string>();
  const out: { method: string; path: string }[] = [];
  for (const r of adminApi.routes) {
    if (r.method === "ALL") continue; // middleware
    const path = r.path.replace(/^\/admin\/api/, "");
    if (path !== "/domains/:domainId" && !path.startsWith("/domains/:domainId/")) continue;
    const key = `${r.method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: r.method, path });
  }
  return out;
}

/**
 * A route path with real IDs. `:id` is a link of the domain (or a token, which then is
 * unknown). Other parameters come from `params`, or are "1".
 */
function fill(
  path: string,
  domainId: number,
  linkId: number,
  params: Record<string, string> = {},
): string {
  return path
    .replace(":domainId", String(domainId))
    .replace(":id", String(linkId))
    .replace(/:([A-Za-z]+)/g, (_, name: string) => params[name] ?? "1");
}

/**
 * A channel, a template, and a site on a domain, for the routes with `:key`, `:templateId`,
 * and `:host`.
 */
async function seedTemplateAndChannel(domainId: number): Promise<Record<string, string>> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO channels (domain_id, key, name, source, suffix, created_at)
     VALUES (?, 'seeded', 'Seeded', 'seeded', 'sd', ?)`,
  )
    .bind(domainId, now)
    .run();
  const id = await env.DB.prepare(
    `INSERT INTO utm_templates (domain_id, name, created_at, updated_at)
     VALUES (?, 'Seeded', ?, ?) RETURNING id`,
  )
    .bind(domainId, now, now)
    .first<number>("id");
  await env.DB.prepare(
    `INSERT INTO sites (domain_id, host, template_id, created_at, updated_at)
     VALUES (?, 'seeded.example.org', NULL, ?, ?)`,
  )
    .bind(domainId, now, now)
    .run();
  return { key: "seeded", templateId: String(id), host: "seeded.example.org" };
}

/** The routes that change data and that only the owner may use (Q65, Task 9). */
const OWNER_ONLY = new Set([
  "PATCH /domains/:domainId",
  "DELETE /domains/:domainId",
  "POST /domains/:domainId/tokens",
  "DELETE /domains/:domainId/tokens/:id",
  // The YOURLS import (Task 12).
  "POST /domains/:domainId/import/runs",
  "POST /domains/:domainId/import/runs/:runId/links",
  "POST /domains/:domainId/import/runs/:runId/totals",
  "POST /domains/:domainId/import/runs/:runId/finish",
  "POST /domains/:domainId/import/runs/:runId/clear",
  // "Stop this import" (Phase 5, Task 5, Q139).
  "POST /domains/:domainId/import/runs/:runId/stop",
  // Webhooks (Phase 3, Task 9, Q88).
  "POST /domains/:domainId/webhooks",
  "PATCH /domains/:domainId/webhooks/:webhookId",
  "DELETE /domains/:domainId/webhooks/:webhookId",
  "POST /domains/:domainId/webhooks/:webhookId/secret",
  "POST /domains/:domainId/webhooks/:webhookId/test",
]);

/**
 * Routes that every member of a domain may use on the member's own rows, viewers too: the
 * revoke of an app approval ("Connected apps", Phase 6, Task 13). A revoke only takes access
 * away. `test/worker/oauth-connected.test.ts` tests who may revoke which grant.
 */
const OWN_ROWS = new Set(["DELETE /domains/:domainId/oauth/grants/:grantId"]);

/** Every webhook route, reads too, is for the owner only (Q88). */
const WEBHOOK_ROUTES = [
  "GET /domains/:domainId/webhooks",
  "POST /domains/:domainId/webhooks",
  "GET /domains/:domainId/webhooks/:webhookId",
  "PATCH /domains/:domainId/webhooks/:webhookId",
  "DELETE /domains/:domainId/webhooks/:webhookId",
  "POST /domains/:domainId/webhooks/:webhookId/secret",
  "POST /domains/:domainId/webhooks/:webhookId/test",
  "GET /domains/:domainId/webhooks/:webhookId/deliveries",
];

/** The redirect rules of Phase 4 and a link password: editors set them (Q124). */
const RULES = {
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  max_clicks: 10,
  password: "a long link password",
  preview: true,
  path_passthrough: true,
  targeting: { rules: [{ id: "r1", countries: ["DE"], destination: "https://example.com/de" }] },
};

/** Bodies that make the routes for editors work. */
const BODIES: Record<string, unknown> = {
  "POST /domains/:domainId/links": { destination: "https://example.com/new", ...RULES },
  // "Add channel" (Phase 3, Task 3): editors add channel links.
  "POST /domains/:domainId/links/:id/channels": { channels: ["seeded"] },
  // The bulk delete of the links list: an ID that is no link, so the other routes keep theirs.
  "POST /domains/:domainId/links/delete": { ids: [999_999_999], confirm: 1 },
  // The bulk tag change of the links list: an ID that is no link too.
  "POST /domains/:domainId/links/tags": { ids: [999_999_999], add: ["seeded"] },
  "PATCH /domains/:domainId/links/:id": { title: "Changed", ...RULES },
  // "Check on the next run" names the destination that the page showed (review R2).
  "POST /domains/:domainId/links/:id/check": { destination: "https://example.com/a" },
  // UTM templates and channels (Phase 3, Task 2): editors change them (Q88).
  "POST /domains/:domainId/channels": { key: "made", name: "Made", source: "made", suffix: "md" },
  "PATCH /domains/:domainId/channels/:key": { name: "Changed" },
  "POST /domains/:domainId/utm-templates": { name: "Made" },
  "PATCH /domains/:domainId/utm-templates/:templateId": { name: "Changed" },
  // "Your sites" (Share to CLCK): editors change them, as templates.
  "POST /domains/:domainId/sites": { host: "made.example.org" },
  "PATCH /domains/:domainId/sites/:host": { template_id: null },
  // The link-in-bio page (Phase 4, Q124): editors save and delete it.
  "PUT /domains/:domainId/bio": {
    title: "Links",
    published: true,
    items: [{ label: "Site", url: "https://example.com/site" }],
  },
};

async function call(
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<Response> {
  return api(path, {
    method,
    cookie,
    ...(MUTATING.has(method) ? { body: body ?? {} } : {}),
  });
}

async function rowCount(
  table: "channels" | "utm_templates" | "sites",
  domainId: number,
): Promise<number> {
  return (
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE domain_id = ?`)
      .bind(domainId)
      .first<number>("n")) ?? 0
  );
}

async function linkCount(domainId: number): Promise<number> {
  return (
    (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM links WHERE domain_id = ? AND deleted_at IS NULL",
    )
      .bind(domainId)
      .first<number>("n")) ?? 0
  );
}

describe("roles for each domain", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    a = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    b = await seedDomain({ hostname: "b.example.net" });
    c = await seedDomain({ hostname: "c.example.net" });
    linkA = await seedLink(a, "a1", "https://example.com/a");
    linkB = await seedLink(b, "b1", "https://example.com/b");
    linkC = await seedLink(c, "c1", "https://example.com/c");
  });

  it("finds the domain routes to test, so the loops below are not empty", () => {
    const keys = domainRoutes().map((r) => `${r.method} ${r.path}`);
    for (const k of [
      "GET /domains/:domainId/links",
      "POST /domains/:domainId/links",
      "POST /domains/:domainId/links/:id/channels",
      "PATCH /domains/:domainId/links/:id",
      "DELETE /domains/:domainId/links/:id",
      // "Check on the next run" (Phase 4, Task 8): editors queue a link.
      "POST /domains/:domainId/links/:id/check",
      "GET /domains/:domainId/stats",
      "GET /domains/:domainId/links/:id/stats.csv",
      "GET /domains/:domainId/tokens",
      "GET /domains/:domainId/channels",
      "POST /domains/:domainId/channels",
      "POST /domains/:domainId/channels/suggested",
      "PATCH /domains/:domainId/channels/:key",
      "DELETE /domains/:domainId/channels/:key",
      "GET /domains/:domainId/utm-templates",
      "POST /domains/:domainId/utm-templates",
      "PATCH /domains/:domainId/utm-templates/:templateId",
      "DELETE /domains/:domainId/utm-templates/:templateId",
      "GET /domains/:domainId/sites",
      "POST /domains/:domainId/sites",
      "PATCH /domains/:domainId/sites/:host",
      "DELETE /domains/:domainId/sites/:host",
      // The link-in-bio page (Phase 4, Task 13): members read it, editors change it (Q124).
      "GET /domains/:domainId/bio",
      "PUT /domains/:domainId/bio",
      "DELETE /domains/:domainId/bio",
      ...OWNER_ONLY,
      ...WEBHOOK_ROUTES,
      // "Connected apps" (Phase 6, Task 13): members list and revoke their own approvals.
      "GET /domains/:domainId/oauth/grants",
      ...OWN_ROWS,
    ]) {
      expect(keys).toContain(k);
    }
  });

  it("gives 404 on every domain route for a user without a membership", async () => {
    const outsider = await memberSession("out@example.com", { [a]: "editor" });
    const params = await seedTemplateAndChannel(c);
    const unknown = await api("/domains/999999/links", { cookie: outsider.cookie });
    expect(unknown.status).toBe(404);
    const unknownBody = await unknown.json();
    for (const r of domainRoutes()) {
      const res = await call(
        r.method,
        fill(r.path, c, linkC, params),
        outsider.cookie,
        BODIES[`${r.method} ${r.path}`],
      );
      expect(res.status, `${r.method} ${r.path}`).toBe(404);
      // The same answer as for a domain that does not exist.
      expect(await res.json(), `${r.method} ${r.path}`).toEqual(unknownBody);
    }
    // Nothing changed on domain C.
    expect(await linkCount(c)).toBe(1);
    expect(await rowCount("channels", c)).toBe(1);
    expect(await rowCount("utm_templates", c)).toBe(1);
    expect(
      await env.DB.prepare("SELECT hostname FROM domains WHERE id = ?").bind(c).first("hostname"),
    ).toBe("c.example.net");
  });

  it("gives 403 on every route of a viewer's domain that changes data, and works for the editor", async () => {
    const user = await memberSession("mixed@example.com", { [a]: "editor", [b]: "viewer" });
    const mutating = domainRoutes().filter(
      (r) => MUTATING.has(r.method) && !OWN_ROWS.has(`${r.method} ${r.path}`),
    );
    expect(mutating.length).toBeGreaterThanOrEqual(14);
    const paramsA = await seedTemplateAndChannel(a);
    const paramsB = await seedTemplateAndChannel(b);

    for (const r of mutating) {
      const key = `${r.method} ${r.path}`;
      const res = await call(r.method, fill(r.path, b, linkB, paramsB), user.cookie, BODIES[key]);
      expect(res.status, `${key} on the viewer's domain`).toBe(403);
    }
    expect(await linkCount(b)).toBe(1);
    expect(await rowCount("channels", b)).toBe(1);
    expect(await rowCount("utm_templates", b)).toBe(1);
    expect(await rowCount("sites", b)).toBe(1);
    // A viewer saves no link-in-bio page (Q124).
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM bio_pages WHERE domain_id = ?")
        .bind(b)
        .first("n"),
    ).toBe(0);
    // A viewer sets no rule and no password (Q124).
    expect(
      await env.DB.prepare("SELECT password_hash, max_clicks, targeting FROM links WHERE id = ?")
        .bind(linkB)
        .first(),
    ).toEqual({ password_hash: null, max_clicks: null, targeting: null });

    for (const r of mutating) {
      const key = `${r.method} ${r.path}`;
      const res = await call(r.method, fill(r.path, a, linkA, paramsA), user.cookie, BODIES[key]);
      if (OWNER_ONLY.has(key)) {
        expect(res.status, `${key} is for the owner`).toBe(403);
      } else {
        expect(res.status, `${key} on the editor's domain`).toBeLessThan(300);
      }
    }
    // The editor set the rules and a password on the link and on the new link.
    const ruled = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM links
       WHERE domain_id = ? AND password_hash IS NOT NULL AND max_clicks = 10 AND targeting IS NOT NULL`,
    )
      .bind(a)
      .first<number>("n");
    expect(ruled).toBe(2);
    expect(await sortClicksErrors()).toEqual([]);
    expect(await groupErrors()).toEqual([]);
  });

  it("gives 403 on every webhook route to an editor and a viewer, reads too (Q88)", async () => {
    const user = await memberSession("hooks@example.com", { [a]: "editor", [b]: "viewer" });
    const now = Date.now();
    const seeded: Record<number, string> = {};
    for (const d of [a, b]) {
      const id = 4_000_000 + d;
      await env.DB.prepare(
        `INSERT INTO webhooks (id, domain_id, name, url_encrypted, host, events, secret_encrypted,
           created_at, updated_at)
         VALUES (?, ?, 'Seeded', 'v1.x.y', 'hooks.example.org', 'links.created', 'v1.x.y', ?, ?)`,
      )
        .bind(id, d, now, now)
        .run();
      seeded[d] = String(id);
    }
    for (const route of WEBHOOK_ROUTES) {
      const [method, path] = route.split(" ") as [string, string];
      for (const d of [a, b]) {
        const res = await call(
          method,
          fill(path, d, d === a ? linkA : linkB, { webhookId: seeded[d] as string }),
          user.cookie,
          {
            name: "x",
            url: "https://hooks.example.org/x",
            events: ["links.created"],
            confirm: "hooks.example.org",
          },
        );
        expect(res.status, `${route} on domain ${d}`).toBe(403);
      }
    }
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first<number>("n");
    expect(left).toBe(2);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").first<number>("n"),
    ).toBe(0);
  });

  it("lets a viewer read the domain", async () => {
    const viewer = await memberSession("v@example.com", { [b]: "viewer" });
    for (const path of [
      `/domains/${b}/links`,
      `/domains/${b}/links/${linkB}`,
      `/domains/${b}/stats`,
      `/domains/${b}/links/${linkB}/stats`,
      `/domains/${b}/links/${linkB}/stats.csv`,
      `/domains/${b}/stats.csv`,
      `/domains/${b}/slug-check?slug=x`,
      `/domains/${b}/utm-values?field=source`,
      `/domains/${b}/channels`,
      `/domains/${b}/utm-templates`,
      `/domains/${b}/bio`,
      `/domains/${b}/oauth/grants?mine=1`,
    ]) {
      expect((await api(path, { cookie: viewer.cookie })).status, path).toBe(200);
    }
    // The usage notes are for the owner only.
    const stats = (await (await api(`/domains/${b}/stats`, { cookie: viewer.cookie })).json()) as {
      usage?: unknown;
    };
    expect(stats.usage).toBeUndefined();
  });

  it("applies a role change on the next request of a session that was open before", async () => {
    const user = await memberSession("ed@example.com", { [a]: "editor" });
    const made = await api(`/domains/${a}/links`, {
      body: { destination: "https://example.com/1" },
      cookie: user.cookie,
    });
    expect(made.status).toBe(201);

    const change = await api(`/users/${user.userId}`, {
      method: "PATCH",
      body: { domains: [{ id: a, role: "viewer" }] },
      cookie: owner.cookie,
    });
    expect(change.status).toBe(200);
    const again = await api(`/domains/${a}/links`, {
      body: { destination: "https://example.com/2" },
      cookie: user.cookie,
    });
    expect(again.status).toBe(403);
    expect((await api(`/domains/${a}/links`, { cookie: user.cookie })).status).toBe(200);

    // No role at all: the domain is gone for the user.
    await api(`/users/${user.userId}`, {
      method: "PATCH",
      body: { domains: [] },
      cookie: owner.cookie,
    });
    expect((await api(`/domains/${a}/links`, { cookie: user.cookie })).status).toBe(404);
    const event = await env.DB.prepare(
      "SELECT target FROM auth_events WHERE type = 'user_roles_changed' ORDER BY id DESC",
    ).first("target");
    expect(event).toBe("ed@example.com");
  });

  it("ends the sessions of a removed user and keeps the user's links", async () => {
    const user = await memberSession("gone@example.com", { [a]: "editor" });
    const made = await api(`/domains/${a}/links`, {
      body: { destination: "https://example.com/kept", slug: "kept" },
      cookie: user.cookie,
    });
    expect(made.status).toBe(201);
    expect((await api("/me", { cookie: user.cookie })).status).toBe(200);

    const wrong = await api(`/users/${user.userId}`, {
      method: "DELETE",
      body: { confirm: "other@example.com" },
      cookie: owner.cookie,
    });
    expect(wrong.status).toBe(400);
    const empty = await api(`/users/${user.userId}`, {
      method: "DELETE",
      body: { confirm: "" },
      cookie: owner.cookie,
    });
    expect(empty.status).toBe(400);
    const removed = await api(`/users/${user.userId}`, {
      method: "DELETE",
      body: { confirm: " Gone@Example.com " },
      cookie: owner.cookie,
    });
    expect(removed.status).toBe(204);

    expect((await api("/me", { cookie: user.cookie })).status).toBe(401);
    expect((await api(`/domains/${a}/links`, { cookie: user.cookie })).status).toBe(401);
    const link = await env.DB.prepare(
      "SELECT created_by FROM links WHERE domain_id = ? AND slug = 'kept'",
    )
      .bind(a)
      .first();
    expect(link).toEqual({ created_by: null });
    for (const table of ["sessions", "user_domains", "passkeys", "recovery_codes"]) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`)
        .bind(user.userId)
        .first<number>("n");
      expect(n, table).toBe(0);
    }
    const event = await env.DB.prepare(
      "SELECT user_id, target FROM auth_events WHERE type = 'user_removed'",
    ).first();
    expect(event).toEqual({ user_id: owner.userId, target: "gone@example.com" });
  });

  it("shows only the user's domains in /me, the domain list, and All domains", async () => {
    const user = await memberSession("two@example.com", { [a]: "viewer", [b]: "editor" });

    const me = (await (await api("/me", { cookie: user.cookie })).json()) as {
      user: { role: string };
      domains: { id: number; role: string }[];
      cloudflare?: unknown;
    };
    expect(me.user.role).toBe("viewer");
    expect(me.cloudflare).toBeUndefined();
    expect(me.domains.map((d) => [d.id, d.role])).toEqual([
      [a, "viewer"],
      [b, "editor"],
    ]);

    const list = (await (await api("/domains", { cookie: user.cookie })).json()) as {
      domains: { id: number; role: string; members?: number }[];
    };
    expect(list.domains.map((d) => [d.id, d.role])).toEqual([
      [a, "viewer"],
      [b, "editor"],
    ]);
    expect(list.domains.every((d) => d.members === undefined)).toBe(true);

    const all = (await (await api("/links?scope=all", { cookie: user.cookie })).json()) as {
      links: { slug: string }[];
    };
    expect(all.links.map((l) => l.slug).sort()).toEqual(["a1", "b1"]);

    // The owner sees every domain, with the number of members (the owner included).
    const ownerMe = (await (await api("/me", { cookie: owner.cookie })).json()) as {
      domains: { id: number; role: string }[];
    };
    expect(ownerMe.domains.map((d) => [d.id, d.role])).toEqual([
      [a, "owner"],
      [b, "owner"],
      [c, "owner"],
    ]);
    const ownerList = (await (await api("/domains", { cookie: owner.cookie })).json()) as {
      domains: { id: number; members: number }[];
    };
    expect(ownerList.domains.map((d) => [d.id, d.members])).toEqual([
      [a, 2],
      [b, 2],
      [c, 1],
    ]);
    const ownerAll = (await (await api("/links?scope=all", { cookie: owner.cookie })).json()) as {
      links: { slug: string }[];
    };
    expect(ownerAll.links.map((l) => l.slug).sort()).toEqual(["a1", "b1", "c1"]);

    // A user without any membership sees no domain and no link.
    const none = await memberSession("none@example.com", {});
    const noneMe = (await (await api("/me", { cookie: none.cookie })).json()) as {
      domains: unknown[];
    };
    expect(noneMe.domains).toEqual([]);
    const noneAll = (await (await api("/links?scope=all", { cookie: none.cookie })).json()) as {
      links: unknown[];
    };
    expect(noneAll.links).toEqual([]);
  });

  it("keeps the owner-only areas for the owner", async () => {
    const editor = await memberSession("ed@example.com", { [a]: "editor", [b]: "editor" });
    const checks: [string, string, unknown?][] = [
      ["POST", "/domains", { hostname: "x.example" }],
      ["GET", `/domains/${a}/tokens`],
      ["POST", `/domains/${a}/tokens`, { name: "t", scopes: ["links:read"] }],
      ["PATCH", `/domains/${b}`, { rootMode: "not_found" }],
      ["DELETE", `/domains/${b}`, { confirm: "b.example.net" }],
      ["GET", "/users"],
      ["PATCH", `/users/${editor.userId}`, { domains: [] }],
      ["DELETE", `/users/${owner.userId}`, { confirm: "owner@example.com" }],
      ["GET", "/invites"],
      ["POST", "/invites", { email: "x@example.com", domains: [{ id: a, role: "editor" }] }],
      ["DELETE", "/invites/1"],
      ["GET", "/cloudflare/status"],
    ];
    for (const [method, path, body] of checks) {
      const res = await call(method, path, editor.cookie, body);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM invites").first<number>("n")).toBe(0);
    expect(await linkCount(b)).toBe(1);
  });

  it("gives nothing for users.role = 'editor': only user_domains decides", async () => {
    // A row from before Q44, or made by hand.
    const row = await env.DB.prepare(
      "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES ('old@example.com', 'old', 'editor', ?) RETURNING id",
    )
      .bind(Date.now())
      .first<{ id: number }>();
    const userId = (row as { id: number }).id;
    const { setCookie } = await createSession(env as AppEnv, userId, null);
    const cookie = setCookie.split(";")[0] as string;
    expect((await api(`/domains/${a}/links`, { cookie })).status).toBe(404);
    expect(
      (await api(`/domains/${a}/links`, { body: { destination: "https://e.org/" }, cookie }))
        .status,
    ).toBe(404);
    expect((await api("/domains", { body: { hostname: "x.example" }, cookie })).status).toBe(403);

    await env.DB.prepare(
      "INSERT INTO user_domains (user_id, domain_id, role, created_at) VALUES (?, ?, 'viewer', 0)",
    )
      .bind(userId, a)
      .run();
    expect((await api(`/domains/${a}/links`, { cookie })).status).toBe(200);
    expect(
      (await api(`/domains/${a}/links`, { body: { destination: "https://e.org/" }, cookie }))
        .status,
    ).toBe(403);
  });

  it("needs a fresh session to change roles or remove a user, and refuses the owner's row", async () => {
    const user = await memberSession("ed@example.com", { [a]: "editor" });
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    const stale = old.setCookie.split(";")[0] as string;
    const patch = await api(`/users/${user.userId}`, {
      method: "PATCH",
      body: { domains: [] },
      cookie: stale,
    });
    expect(patch.status).toBe(403);
    expect(await patch.json()).toMatchObject({ error: { code: "reauth_required" } });
    const del = await api(`/users/${user.userId}`, {
      method: "DELETE",
      body: { confirm: "ed@example.com" },
      cookie: stale,
    });
    expect(del.status).toBe(403);
    expect(
      await env.DB.prepare("SELECT role FROM user_domains WHERE user_id = ?")
        .bind(user.userId)
        .first("role"),
    ).toBe("editor");

    const ownPatch = await api(`/users/${owner.userId}`, {
      method: "PATCH",
      body: { domains: [{ id: a, role: "viewer" }] },
      cookie: owner.cookie,
    });
    expect(ownPatch.status).toBe(409);
    const ownDelete = await api(`/users/${owner.userId}`, {
      method: "DELETE",
      body: { confirm: "owner@example.com" },
      cookie: owner.cookie,
    });
    expect(ownDelete.status).toBe(409);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM user_domains WHERE user_id = ?")
        .bind(owner.userId)
        .first<number>("n"),
    ).toBe(0);
    expect(
      await env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(owner.userId).first("role"),
    ).toBe("owner");
  });

  it("refuses the owner role, unknown domains, and repeated domains in a role change", async () => {
    const user = await memberSession("ed@example.com", { [a]: "editor" });
    for (const domains of [
      [{ id: a, role: "owner" }],
      [{ id: 999_999, role: "viewer" }],
      [
        { id: a, role: "viewer" },
        { id: a, role: "editor" },
      ],
      "all",
    ]) {
      const res = await api(`/users/${user.userId}`, {
        method: "PATCH",
        body: { domains },
        cookie: owner.cookie,
      });
      expect(res.status, JSON.stringify(domains)).toBe(400);
    }
    expect(
      await env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(user.userId).first("role"),
    ).toBe("viewer");
    expect(
      await env.DB.prepare("SELECT role FROM user_domains WHERE user_id = ?")
        .bind(user.userId)
        .first("role"),
    ).toBe("editor");
  });

  it("lists users with their domains and roles", async () => {
    const user: Member = await memberSession("ed@example.com", { [a]: "editor", [c]: "viewer" });
    const res = (await (await api("/users", { cookie: owner.cookie })).json()) as {
      users: { id: number; email: string; owner: boolean; domains: unknown[] }[];
    };
    expect(res.users.map((u) => [u.email, u.owner])).toEqual([
      ["owner@example.com", true],
      ["ed@example.com", false],
    ]);
    expect(res.users[0]?.domains).toEqual([]);
    expect(res.users[1]).toMatchObject({
      id: user.userId,
      domains: [
        { id: a, hostname: "links.example.com", role: "editor" },
        { id: c, hostname: "c.example.net", role: "viewer" },
      ],
    });
  });

  it("deletes the memberships and invite roles of a removed domain", async () => {
    const user = await memberSession("ed@example.com", { [a]: "editor", [c]: "viewer" });
    await env.DB.prepare("DELETE FROM link_totals WHERE domain_id = ?").bind(c).run();
    await env.DB.prepare("DELETE FROM links WHERE domain_id = ?").bind(c).run();
    const invite = await api("/invites", {
      body: { email: "new@example.com", domains: [{ id: c, role: "viewer" }] },
      cookie: owner.cookie,
    });
    expect(invite.status).toBe(201);
    const res = await api(`/domains/${c}`, {
      method: "DELETE",
      body: { confirm: "c.example.net" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(204);
    expect(
      await env.DB.prepare("SELECT domain_id FROM user_domains WHERE user_id = ?")
        .bind(user.userId)
        .all(),
    ).toMatchObject({ results: [{ domain_id: a }] });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM invite_domains").first<number>("n"),
    ).toBe(0);
  });

  it("gives 403 on the Fathom lists to an editor and a viewer, and lets the owner read them (Q121)", async () => {
    const user = await memberSession("fathom@example.com", { [a]: "editor", [b]: "viewer" });
    const token = { FATHOM_API_TOKEN: "fathom-token" } as Partial<AppEnv>;
    for (const path of ["/fathom/sites", "/fathom/sites/CDBUGS/events"]) {
      const res = await api(path, { cookie: user.cookie, env: token });
      expect(res.status, path).toBe(403);
      // The owner gets past the role check: without a token, 409.
      const own = await api(path, { cookie: owner.cookie, env: { FATHOM_API_TOKEN: "" } });
      expect(own.status, path).toBe(409);
    }
    // The site of a domain is a setting of the owner.
    const res = await api(`/domains/${a}`, {
      method: "PATCH",
      body: { fathomSiteId: "CDBUGS" },
      cookie: user.cookie,
    });
    expect(res.status).toBe(403);
  });
});

describe("the app registry and the switches (Phase 6, Task 4)", () => {
  /** Every route of the admin API under `/oauth/apps` and `/oauth/settings`, from the router. */
  function oauthOwnerRoutes(): { method: string; path: string }[] {
    const seen = new Set<string>();
    const out: { method: string; path: string }[] = [];
    for (const r of adminApi.routes) {
      if (r.method === "ALL") continue;
      const path = r.path.replace(/^\/admin\/api/, "");
      if (!/^\/oauth\/(apps|settings)(\/|$)/.test(path)) continue;
      const key = `${r.method} ${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ method: r.method, path });
    }
    return out;
  }

  it("gives 403 to an editor and a viewer on every route, reads too, and changes nothing", async () => {
    await resetDb();
    owner = await setupOwner();
    a = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    const routes = oauthOwnerRoutes();
    expect(routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      [
        "GET /oauth/apps",
        "POST /oauth/apps",
        "POST /oauth/apps/document/read",
        "POST /oauth/apps/document",
        "PATCH /oauth/apps/:appId",
        "POST /oauth/apps/:appId/secret",
        "DELETE /oauth/apps/:appId",
        "GET /oauth/settings",
        "PUT /oauth/settings",
      ].sort(),
    );
    const now = Date.now();
    const appId = await env.DB.prepare(
      `INSERT INTO oauth_clients (client_id, kind, name, redirect_uris, secret_hash, members,
         created_at, updated_at)
       VALUES ('clck_app_AAAAAAAAAAAAAAAAAAAAAA', 'registered', 'Seeded',
         '["https://app.example.com/cb"]', 'hash', 1, ?, ?) RETURNING id`,
    )
      .bind(now, now)
      .first<number>("id");
    const before = JSON.stringify([
      (await env.DB.prepare("SELECT * FROM oauth_clients").all()).results,
      (await env.DB.prepare("SELECT * FROM settings").all()).results,
    ]);
    const editor = await memberSession("ed@example.com", { [a]: "editor" });
    const viewer = await memberSession("vi@example.com", { [a]: "viewer" });
    const bodies: Record<string, unknown> = {
      "POST /oauth/apps": {
        name: "x",
        redirect_uris: ["https://app.example.com/x"],
        confidential: true,
      },
      "PATCH /oauth/apps/:appId": { members: false },
      "DELETE /oauth/apps/:appId": { confirm: "Seeded" },
      "PUT /oauth/settings": { key: "oauth", on: true },
      "POST /oauth/apps/document/read": { url: "https://client.example.com/c.json" },
    };
    for (const user of [editor, viewer]) {
      for (const r of routes) {
        const key = `${r.method} ${r.path}`;
        const res = await call(
          r.method,
          r.path.replace(":appId", String(appId)),
          user.cookie,
          bodies[key],
        );
        expect(res.status, key).toBe(403);
        expect(await res.json(), key).toMatchObject({ error: { code: "forbidden" } });
      }
    }
    expect(
      JSON.stringify([
        (await env.DB.prepare("SELECT * FROM oauth_clients").all()).results,
        (await env.DB.prepare("SELECT * FROM settings").all()).results,
      ]),
    ).toBe(before);
    // Without a session: 401.
    for (const r of routes) {
      const res = await api(r.path.replace(":appId", String(appId)), {
        method: r.method,
        ...(MUTATING.has(r.method) ? { body: {} } : {}),
      });
      expect(res.status, `${r.method} ${r.path}`).toBe(401);
    }
  });
});
